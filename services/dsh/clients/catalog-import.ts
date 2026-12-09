import { captureJsonArray, captureJsonRecord, exactJsonKeys } from "@bthwani/http-json";
import { type BrowserIdentitySession, isIdentityActorId } from "@bthwani/identity";
import { dshOperations } from "./generated/dsh-operations.ts";
import { DshPublicError } from "./owner-error.ts";
import { createBrowserDshAccess, privateOwnerRequest } from "./private-owner-request.ts";
import { isDshOperationId, isPublicId, utf8Within } from "./wire-values.ts";

export type MerchantCatalogImportRow = Readonly<{ row: number; name: string; priceYer: string; stockUnits: string; offerId?: string; expectedVersion?: number; createDraft?: true; sourceIssue?: "INVALID_ROW" }>;
export type MerchantCatalogImportChange = Readonly<{ sourceSha256: string; rows: readonly MerchantCatalogImportRow[] }>;
const heldReasons = ["UNSELECTED", "DUPLICATE", "INVALID_VALUES", "AMBIGUOUS_OR_CHANGED", "INELIGIBLE", "STALE_VERSION_OR_NAME"] as const;
type HeldReason = typeof heldReasons[number];
export type MerchantCatalogImportOutcome = Readonly<{ row: number } & (
  { status: "ACCEPTED"; reason: "UPDATED"; offerId: string; resultVersion: number } |
  { status: "ACCEPTED"; reason: "CREATED"; offerId: string; resultVersion: 1 } |
  { status: "HELD"; reason: HeldReason; offerId?: never; resultVersion?: never } |
  { status: "FAILED"; reason: "OPERATION_CONFLICT"; offerId?: never; resultVersion?: never }
)>;
export type MerchantCatalogImportResult = Readonly<{ actorId: string; storeId: string; runId: string; sourceSha256: string; total: number; processed: number; accepted: number; held: number; failed: number; offset: number; outcomes: readonly MerchantCatalogImportOutcome[] }>;
type ImportMethod = "GET" | "PUT" | "PATCH";

const digest = /^[a-f0-9]{64}$/;
const maxRows = 5000;
const pageSize = 25;
const byteLimit = 8 * 1024 * 1024;
function isHeldReason(value: string): value is HeldReason {
  return heldReasons.some(reason => reason === value);
}
function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}
function boundedText(value: unknown, max: number): value is string {
  return typeof value === "string" && !value.includes(String.fromCharCode(0)) && utf8Within(value, max);
}

function rowFrom(raw: unknown, index: number): MerchantCatalogImportRow | undefined {
  const value = captureJsonRecord(raw);
  if (!value) return undefined;
  const { row, name, priceYer, stockUnits, offerId, expectedVersion, createDraft, sourceIssue } = value;
  if (row !== index + 2 || !boundedText(name, 4096) || !boundedText(priceYer, 128) || !boundedText(stockUnits, 128)) return undefined;
  const base = { row, name, priceYer, stockUnits };
  const keys = ["row", "name", "priceYer", "stockUnits"];
  if (sourceIssue !== undefined) {
    return sourceIssue === "INVALID_ROW" && exactJsonKeys(value, [...keys, "sourceIssue"]) ? Object.freeze({ ...base, sourceIssue }) : undefined;
  }
  if (offerId !== undefined) {
    return isPublicId(offerId) && integer(expectedVersion, 1, Number.MAX_SAFE_INTEGER - 1) &&
      exactJsonKeys(value, [...keys, "offerId", "expectedVersion"]) ? Object.freeze({ ...base, offerId, expectedVersion }) : undefined;
  }
  if (createDraft !== undefined) {
    return createDraft === true && expectedVersion === undefined && exactJsonKeys(value, [...keys, "createDraft"])
      ? Object.freeze({ ...base, createDraft }) : undefined;
  }
  return exactJsonKeys(value, keys) ? Object.freeze(base) : undefined;
}

// One detached manifest binds validation, actual JSON and acknowledgement.
// The owner, not this client, resolves identity and admits individual rows.
function manifestFrom(raw: unknown): MerchantCatalogImportChange | undefined {
  const value = captureJsonRecord(raw);
  if (!value || !exactJsonKeys(value, ["sourceSha256", "rows"])) return undefined;
  const { sourceSha256 } = value;
  const rows = captureJsonArray(value.rows, maxRows);
  if (typeof sourceSha256 !== "string" || !digest.test(sourceSha256) || !rows || rows.length === 0) return undefined;
  const captured: MerchantCatalogImportRow[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rowFrom(rows[i], i);
    if (!row) return undefined;
    captured.push(row);
  }
  const result = Object.freeze({ sourceSha256, rows: Object.freeze(captured) });
  // The DSH owner bounds its immutable encoding/json.Marshal representation,
  // not just the incoming JSON. Go's native HTMLEscape adds five bytes for
  // ASCII <, >, & and three for U+2028/U+2029. Account for the expansion
  // without allocating another serialized manifest or changing its identity.
  const wire = JSON.stringify(result);
  let ownerBudget = byteLimit;
  if (wire.length > ownerBudget) return undefined;
  for (let i = 0; i < wire.length; i++) {
    const code = wire.charCodeAt(i);
    if (code === 0x3c || code === 0x3e || code === 0x26) ownerBudget -= 5;
    else if (code === 0x2028 || code === 0x2029) ownerBudget -= 3;
    if (wire.length > ownerBudget) return undefined;
  }
  return utf8Within(wire, ownerBudget) ? result : undefined;
}
export function validMerchantCatalogImportChange(input: unknown): input is MerchantCatalogImportChange {
  return manifestFrom(input) !== undefined;
}

function invalidReceipt(): never { throw new DshPublicError(502, "OWNER_RESPONSE_INVALID"); }

function outcomeFrom(raw: unknown, expectedRow: number): MerchantCatalogImportOutcome {
  const value = captureJsonRecord(raw);
  if (!value) invalidReceipt();
  const { row, status, reason, offerId, resultVersion } = value;
  if (row !== expectedRow || typeof reason !== "string") invalidReceipt();
  if (status === "ACCEPTED" && reason === "CREATED" && exactJsonKeys(value, ["row", "status", "reason", "offerId", "resultVersion"]) &&
    isPublicId(offerId) && resultVersion === 1) {
    return Object.freeze({ row, status, reason, offerId, resultVersion: 1 });
  }
  if (status === "ACCEPTED" && reason === "UPDATED" && exactJsonKeys(value, ["row", "status", "reason", "offerId", "resultVersion"]) &&
    isPublicId(offerId) && integer(resultVersion, 2, Number.MAX_SAFE_INTEGER)) {
    return Object.freeze({ row, status, reason, offerId, resultVersion });
  }
  if (exactJsonKeys(value, ["row", "status", "reason"])) {
    if (status === "FAILED" && reason === "OPERATION_CONFLICT") return Object.freeze({ row, status, reason });
    if (status === "HELD" && isHeldReason(reason)) return Object.freeze({ row, status, reason });
  }
  return invalidReceipt();
}

// Replayed PUT receipts bind each visible outcome to the actual immutable
// manifest. GET/PATCH have no manifest; the DSH backend proves that relation.
function selectedOfferCounts(rows: readonly MerchantCatalogImportRow[]): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const row of rows) {
    if (row.offerId !== undefined) counts.set(row.offerId, (counts.get(row.offerId) ?? 0) + 1);
  }
  return counts;
}

function matchesManifestOutcome(outcome: MerchantCatalogImportOutcome, row: MerchantCatalogImportRow, counts: ReadonlyMap<string, number>): boolean {
  if (row.sourceIssue === "INVALID_ROW") return outcome.status === "HELD" && outcome.reason === "INVALID_VALUES";
  const selected = row.offerId !== undefined || row.createDraft === true;
  if (row.offerId !== undefined && (counts.get(row.offerId) ?? 0) > 1)
    return outcome.status === "HELD" && (outcome.reason === "DUPLICATE" || outcome.reason === "INVALID_VALUES");
  switch (outcome.status) {
    case "ACCEPTED":
      if (row.createDraft === true)
        return outcome.reason === "CREATED" && outcome.resultVersion === 1;
      return outcome.reason === "UPDATED" && selected && outcome.offerId === row.offerId && row.expectedVersion !== undefined && outcome.resultVersion === row.expectedVersion + 1;
    case "FAILED": return selected;
    case "HELD":
      switch (outcome.reason) {
        case "INVALID_VALUES": case "DUPLICATE": return true;
        case "UNSELECTED": return !selected;
        case "AMBIGUOUS_OR_CHANGED": case "INELIGIBLE": case "STALE_VERSION_OR_NAME": return selected;
      }
  }
}

function validImportScope(actorId: unknown, storeId: unknown, runId: unknown): boolean {
  return isIdentityActorId(actorId) && isPublicId(storeId) &&
    isDshOperationId(runId);
}

export function parseMerchantCatalogImportResult(raw: unknown, actorId: string, storeId: string, runId: string): MerchantCatalogImportResult {
  const payload = captureJsonRecord(raw);
  if (!payload || !exactJsonKeys(payload, ["actorId", "storeId", "runId", "sourceSha256", "total", "processed", "accepted", "held", "failed", "offset", "outcomes"])) invalidReceipt();
  const { sourceSha256, total, processed, accepted, held, failed, offset } = payload;
  if (!validImportScope(actorId, storeId, runId) || payload.actorId !== actorId || payload.storeId !== storeId || payload.runId !== runId ||
    typeof sourceSha256 !== "string" || !digest.test(sourceSha256) ||
    !integer(total, 1, maxRows) || !integer(processed, 0, total) || !integer(accepted, 0, processed) || !integer(held, 0, processed) || !integer(failed, 0, processed) ||
    (processed !== total && processed % pageSize !== 0) || accepted + held + failed !== processed || !integer(offset, 0, processed)) invalidReceipt();
  const length = Math.min(pageSize, processed - offset);
  const outcomes = captureJsonArray(payload.outcomes, length);
  if (!outcomes || outcomes.length !== length) invalidReceipt();
  const captured = outcomes.map((row, i) => outcomeFrom(row, offset + i + 2));
  const counts = { ACCEPTED: 0, HELD: 0, FAILED: 0 };
  const acceptedOffers = new Set<string>();
  for (const outcome of captured) {
    counts[outcome.status]++;
    if (outcome.status === "ACCEPTED") {
      if (acceptedOffers.has(outcome.offerId)) invalidReceipt();
      acceptedOffers.add(outcome.offerId);
    }
  }
  if (counts.ACCEPTED > accepted || counts.HELD > held || counts.FAILED > failed) invalidReceipt();
  return Object.freeze({ actorId, storeId, runId, sourceSha256, total, processed, accepted, held, failed, offset, outcomes: Object.freeze(captured) });
}

export function prepareMerchantCatalogImport(actorId: string, storeId: string, runId: string, method: ImportMethod, change?: MerchantCatalogImportChange, offset = 0) {
  const captured = method === "PUT" ? manifestFrom(change) : undefined;
  if (!validImportScope(actorId, storeId, runId) || (method !== "GET" && method !== "PUT" && method !== "PATCH") ||
    !integer(offset, 0, maxRows) || (method !== "GET" && offset !== 0) ||
    (method === "PUT" ? !captured : change !== undefined)) throw new DshPublicError(400, "INVALID_REQUEST");
  const counts = captured ? selectedOfferCounts(captured.rows) : new Map<string, number>();
  const acceptResult = (payload: unknown): MerchantCatalogImportResult => {
    try {
      const result = parseMerchantCatalogImportResult(payload, actorId, storeId, runId);
      if (method === "PATCH") {
        const completed = result.processed === result.total;
        const lastChunk = Math.floor((result.processed - 1) / pageSize) * pageSize;
        if (result.processed === 0 ||
          (result.offset !== lastChunk && !(completed && result.offset === result.processed))) invalidReceipt();
      } else if (result.offset !== Math.min(offset, result.processed)) invalidReceipt();
      if (captured) {
        if (result.sourceSha256 !== captured.sourceSha256 || result.total !== captured.rows.length) invalidReceipt();
        for (const outcome of result.outcomes) {
          const submitted = captured.rows[outcome.row - 2];
          if (!submitted || !matchesManifestOutcome(outcome, submitted, counts)) invalidReceipt();
        }
      }
      return result;
    } catch {
      throw new DshPublicError(502, method === "GET" ? "OWNER_RESPONSE_INVALID" : "OPERATION_RESULT_UNKNOWN");
    }
  };
  return { change: captured, acceptResult };
}

export async function merchantCatalogImport(origin: string, actorId: string, storeId: string, runId: string, bearer: string, method: ImportMethod, signal: AbortSignal, change?: MerchantCatalogImportChange, offset = 0): Promise<MerchantCatalogImportResult> {
  const prepared = prepareMerchantCatalogImport(actorId, storeId, runId, method, change, offset);
  const operation = method === "GET" ? dshOperations.readMerchantCatalogImport : method === "PUT" ? dshOperations.startMerchantCatalogImport : dshOperations.advanceMerchantCatalogImport;
  const path = operation.path.replace("{storeID}", storeId).replace("{runID}", runId) + (method === "GET" && offset ? "?offset=" + offset : "");
  return prepared.acceptResult(await privateOwnerRequest(origin, path, bearer, method, prepared.change, signal));
}

export function createBrowserMerchantCatalogImport(identityOrigin: string,origin: string,session: BrowserIdentitySession) {
  const { execute, session: admitted }=createBrowserDshAccess(identityOrigin,origin,session,["merchant"]);
  return (storeId: string,runId: string,method: ImportMethod,signal: AbortSignal,change?: MerchantCatalogImportChange,offset=0)=>{
    const prepared=prepareMerchantCatalogImport(admitted.actorId,storeId,runId,method,change,offset);
    const id=method==="GET"?"readMerchantCatalogImport":method==="PUT"?"startMerchantCatalogImport":"advanceMerchantCatalogImport";
    const path=dshOperations[id].path.replace("{storeID}",storeId).replace("{runID}",runId)+(method==="GET"&&offset?"?offset="+offset:"");
    return execute(signal,id,path,prepared.change,prepared.acceptResult);
  };
}
