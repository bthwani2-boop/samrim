import { type MerchantCatalogOffer, type MerchantCatalogPage, type MerchantCatalogStatus, parseMerchantCatalogPage } from "@bthwani/dsh";

export type CatalogSelectors = { query?: string; status?: MerchantCatalogStatus };
export type CatalogReader = (
  storeId: string, actorId: string, signal: AbortSignal,
  options: { limit: number; cursor?: string } & CatalogSelectors,
) => Promise<MerchantCatalogPage>;

const catalogReadTimeoutMs = 120000;

type CatalogReadScope = Readonly<{ read: CatalogReader; check: () => void }>;

// One budget for checking the Store, reading pages and preparing the result.
// A queued timer is not evidence that the operation still has time left.
export async function runCatalogRead<T>(
  controller: AbortController, owner: CatalogReader, task: (scope: CatalogReadScope) => Promise<T>,
): Promise<T> {
  const { signal } = controller;
  signal.throwIfAborted();
  const cutoff = performance.now() + catalogReadTimeoutMs;
  const expire = () => controller.abort(new Error("CATALOG_READ_TIMEOUT"));
  const check = () => {
    if (!signal.aborted && performance.now() >= cutoff) expire();
    signal.throwIfAborted();
  };
  const read: CatalogReader = async (...args) => {
    check();
    const page = await owner(...args);
    check();
    return page;
  };
  let interrupt!: () => void;
  const interrupted = new Promise<never>((_resolve, reject) => {
    interrupt = () => reject(signal.reason);
    signal.addEventListener("abort", interrupt, { once: true });
  });
  const timer = setTimeout(expire, catalogReadTimeoutMs);
  try {
    const result = await Promise.race([interrupted, Promise.resolve().then(() => {
      check();
      return task({ read, check });
    })]);
    check();
    return result;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", interrupt);
  }
}

const pageSize = 50;
const maxRows = 5000;

// The complete sequential owner traversal is shared by preview and export.
// It is not a transactional snapshot. An advertised continuation that
// disappears is an inconsistent observation, never a successful empty end.
export async function collectMerchantCatalogOffers(
  actorId: string, storeId: string, signal: AbortSignal, read: CatalogReader,
  selectors: CatalogSelectors = {},
): Promise<MerchantCatalogOffer[]> {
  const selection = {
    limit: pageSize,
    ...(selectors.query === undefined ? {} : { query: selectors.query }),
    ...(selectors.status === undefined ? {} : { status: selectors.status }),
  };
  const offers: MerchantCatalogOffer[] = [];
  let cursor: string | undefined;

  while (offers.length < maxRows) {
    signal.throwIfAborted();
    const options = { ...selection, ...(cursor === undefined ? {} : { cursor }) };
    const response = await read(storeId, actorId, signal, { ...options });
    signal.throwIfAborted();

    // Admit every page through the existing owner contract, which also
    // captures independent row values before the next asynchronous read.
    let page: MerchantCatalogPage;
    try {
      page = parseMerchantCatalogPage(response, actorId, storeId, options);
    } catch (cause) {
      throw new Error("CATALOG_EXPORT_SCOPE", { cause });
    }
    // A previously advertised continuation must actually contain a row.
    if (cursor !== undefined && page.items.length === 0) {
      throw new Error("CATALOG_EXPORT_SCOPE");
    }
    offers.push(...page.items);
    if (page.nextCursor === undefined) return offers;
    cursor = page.nextCursor;
  }
  throw new Error("CATALOG_EXPORT_LIMIT");
}
