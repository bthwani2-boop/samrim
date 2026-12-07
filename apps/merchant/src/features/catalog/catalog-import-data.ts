import { type MerchantCatalogImportChange, type MerchantCatalogOffer, validMerchantCatalogDraft, validMerchantCatalogImportChange } from "@bthwani/dsh";
import { type CatalogReader, collectMerchantCatalogOffers } from "./catalog-read.ts";

// Local file preflight is not DSH import admission or identity resolution.
export const catalogImportByteLimit = 8 * 1024 * 1024;
export const csvPreviewByteLimit = catalogImportByteLimit;
const rowLimit = 5000;

export async function readCatalogFileBytes(
  file: Pick<Blob, "size" | "stream">,
  signal: AbortSignal,
  checkpoint?: () => void,
): Promise<{ bytes: Uint8Array<ArrayBuffer> }> {
  const current = () => {
    signal.throwIfAborted();
    checkpoint?.();
  };
  const size = file.size;
  if (!Number.isSafeInteger(size) || size <= 0 || size > catalogImportByteLimit) {
    throw new Error("CSV_LIMIT");
  }
  current();
  // Use one bounded stream. The enclosing review owns the budget; check it
  // during file reads too, not only after a stream finally reaches EOF.
  const reader = file.stream().getReader();
  let completed = false;
  let cancellationStarted = false;
  const cancel = () => {
    if (completed || cancellationStarted) return;
    cancellationStarted = true;
    // Cleanup must not hold the review hostage to an uncooperative source.
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (;;) {
      current();
      const chunk = await reader.read();
      current();
      if (chunk.done) {
        completed = true;
        break;
      }
      if (chunk.value.byteLength > size - offset) throw new Error("CSV_LIMIT");
      bytes.set(chunk.value, offset);
      offset += chunk.value.byteLength;
    }
    if (offset !== size) throw new Error("CSV_FORMAT");
    current();
    return { bytes };
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

export function decodeCatalogCsvBytes(bytes: Uint8Array): string {
  let source: string;
  try {
    // Preserve decoded code points and original bytes. CSV framing, including
    // its single optional leading BOM, belongs to the CSV parser.
    source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error("CSV_FORMAT");
  }
  return source;
}

export async function readCatalogCsv(
  file: Pick<Blob, "size" | "stream">,
  signal: AbortSignal,
  checkpoint?: () => void,
): Promise<{ source: string; bytes: Uint8Array<ArrayBuffer> }> {
  const { bytes } = await readCatalogFileBytes(file, signal, checkpoint);
  return { source: decodeCatalogCsvBytes(bytes), bytes };
}

type StoreNameMatch = Readonly<{ count: number; priceYer?: string; stockUnits?: number; published?: boolean }>;
export type CatalogImportPreviewRow = Readonly<{
  row: number; name: string; priceYer: string; stockUnits: string;
  reason: "invalid" | "duplicate-name" | "owner-review" | "existing-store-name";
  match?: StoreNameMatch;
  editableDraft?: MerchantCatalogOffer;
}>;
type PreviewRow = CatalogImportPreviewRow;
export type CatalogImportRecord = Readonly<{ row: number; cells: readonly string[] }>;

export function trimCatalogLookupName(name: string): string {
  // DSH looks up names with PostgreSQL btrim, which removes only spaces.
  return name.replace(/^ +| +$/gu, "");
}

export function catalogImportNameKey(name: string): string {
  return trimCatalogLookupName(name).normalize("NFC").toLowerCase();
}

export function previewCatalogCsv(input: string): PreviewRow[] {
  if (input.length > csvPreviewByteLimit) throw new Error("CSV_LIMIT");
  if (input.includes("\u0000")) throw new Error("CSV_FORMAT");

  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let state: "plain" | "quoted" | "closed" = "plain";
  const pushCell = () => {
    // Retain only one extra field as evidence of a malformed record.
    if (row.length < 4) row.push(cell);
    cell = "";
    state = "plain";
  };
  const pushRow = () => {
    pushCell();
    rows.push(row);
    if (rows.length > rowLimit + 1) throw new Error("CSV_LIMIT");
    row = [];
  };

  const text = input.replace(/^\uFEFF/, "");
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (state === "quoted") {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          state = "closed";
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === ",") {
      pushCell();
    } else if (ch === "\n") {
      pushRow();
    } else if (ch === "\r") {
      if (text[++i] !== "\n") throw new Error("CSV_FORMAT");
      pushRow();
    } else if (state === "closed") {
      throw new Error("CSV_FORMAT");
    } else if (ch === '"') {
      if (cell !== "") throw new Error("CSV_FORMAT");
      state = "quoted";
    } else {
      cell += ch;
    }
  }
  if (state === "quoted") throw new Error("CSV_FORMAT");
  if (row.length || cell || state === "closed") pushRow();
  if (rows.length < 2 || rows[0]?.length !== 3 ||
      rows[0][0] !== "name" || rows[0][1] !== "price_yer" || rows[0][2] !== "stock_units") {
    throw new Error("CSV_HEADER");
  }

  const records = rows.slice(1).map((cells, i) => ({ row: i + 2, cells }));
  return previewCatalogRecords(records);
}

export function previewCatalogRecords(records: readonly CatalogImportRecord[]): CatalogImportPreviewRow[] {
  if (records.length > rowLimit) throw new Error("CSV_LIMIT");
  const names = new Map<string, number>();
  for (const { cells } of records) {
    const [name = ""] = cells;
    const key = catalogImportNameKey(name);
    if (key) names.set(key, (names.get(key) ?? 0) + 1);
  }
  return records.map(({ row, cells }) => {
    const [rawName = "", rawPrice = "", rawStock = ""] = cells;
    const name = trimCatalogLookupName(rawName);
    const priceYer = rawPrice.trim();
    const stockUnits = rawStock.trim();
    // Lookup preserves the raw name (apart from PostgreSQL btrim spaces),
    // whereas the draft validator checks its trimmed semantic value. Admit
    // both representations before allowing an owner comparison. Use the
    // canonical SDK manifest validator on a one-row preflight envelope;
    // its placeholder digest and row position are never submitted.
    const valid = cells.length === 3 && /^[0-9]{1,10}$/.test(stockUnits) &&
      validMerchantCatalogDraft({
        operationId: "preview-draft-0001", name, priceYer, stockUnits: Number(stockUnits),
      }) && validMerchantCatalogImportChange({
        sourceSha256: "0".repeat(64), rows: [{ row: 2, name, priceYer, stockUnits }],
      });
    const duplicate = (names.get(catalogImportNameKey(name)) ?? 0) > 1;
    return { row, name, priceYer, stockUnits,
      reason: !valid ? "invalid" : duplicate ? "duplicate-name" : "owner-review" };
  });
}

// Retain only the locally parsed input and its original byte digest for the
// current mounted Store review. Owner observations must never become source.
export function createCatalogImportSource(input: string, sourceSha256: string) {
  if (!/^[a-f0-9]{64}$/.test(sourceSha256)) throw new Error("CSV_FORMAT");
  return createCatalogImportSourceFromRows(previewCatalogCsv(input), sourceSha256);
}

export function createCatalogImportSourceFromRows(rows: readonly CatalogImportPreviewRow[], sourceSha256: string) {
  if (!/^[a-f0-9]{64}$/.test(sourceSha256)) throw new Error("CSV_FORMAT");
  if (rows.length > rowLimit) throw new Error("CSV_LIMIT");
  return Object.freeze({
    sourceSha256,
    rows: Object.freeze(rows.map(row => Object.freeze(row))),
  });
}

/** Names are observations, never canonical identity resolution or admission. */
export async function reviewCatalogImportRows(
  rows: readonly PreviewRow[], actorId: string, storeId: string, signal: AbortSignal, read: CatalogReader,
): Promise<PreviewRow[]> {
  const offers = await collectMerchantCatalogOffers(actorId, storeId, signal, read);
  signal.throwIfAborted();
  const existing = new Map<string, StoreNameMatch & { draft?: MerchantCatalogOffer }>();
  for (const offer of offers) {
    const name = catalogImportNameKey(offer.name);
    const previous = existing.get(name);
    existing.set(name, previous ? { count: previous.count + 1 } : {
      count: 1, priceYer: offer.priceYer, stockUnits: offer.stockUnits, published: offer.published,
      ...(offer.draftEditable ? { draft: offer } : {}),
    });
  }
  return rows.map(row => {
    const match = row.reason === "owner-review" ? existing.get(catalogImportNameKey(row.name)) : undefined;
    if (!match) return row;
    const { draft, ...observation } = match;
    return { ...row, reason: "existing-store-name", match: observation,
      ...(draft ? { editableDraft: draft } : {}) };
  });
}

export function buildImportManifest(
  rows: readonly PreviewRow[], sourceSha256: string, selected: ReadonlySet<number>,
): MerchantCatalogImportChange {
  return {
    sourceSha256,
    rows: rows.map(row => {
      if (row.reason === "invalid") {
        // The original file is identified by its byte digest. Invalid rows
        // retain bounded diagnostics but cannot acquire an edit target.
        const field = (value: string, max: number) => {
          const characters = [...value];
          return characters.length <= max && !characters.some(c => {
            const code = c.codePointAt(0) ?? 0;
            return code < 32 || code === 127 || (c.length === 1 && code >= 0xd800 && code <= 0xdfff);
          }) ? value : "";
        };
        return { row: row.row, name: field(row.name, 160), priceYer: field(row.priceYer, 19),
          stockUnits: field(row.stockUnits, 10), sourceIssue: "INVALID_ROW" };
      }
      const draft = row.editableDraft;
      return { row: row.row, name: row.name, priceYer: row.priceYer, stockUnits: row.stockUnits,
        ...(draft && selected.has(row.row) ? { offerId: draft.id, expectedVersion: draft.draftVersion } :
          !draft && !row.match && row.reason === "owner-review" && selected.has(row.row) ? { createDraft: true as const } : {}) };
    }),
  };
}
