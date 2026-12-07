import { type MerchantCatalogOffer, type MerchantCatalogPage, type MerchantCatalogStatus, parseMerchantCatalogPage } from "@bthwani/dsh";
import { createHttpDeadline } from "@bthwani/http-json";

export type CatalogSelectors = { query?: string; status?: MerchantCatalogStatus };
export type CatalogReader = (
  storeId: string, actorId: string, signal: AbortSignal,
  options: { limit: number; cursor?: string } & CatalogSelectors,
) => Promise<MerchantCatalogPage>;

const catalogReadTimeoutMs = 120000;

type CatalogReadScope = Readonly<{ read: CatalogReader; check: () => void }>;

// The complete read owns one bounded lifetime, one signal and one sequential
// owner request at a time. No captured scope can dispatch or deliver a result
// after its task ends. The caller's controller stays usable after success
// because subsequent CSV delivery is outside the read lifetime.
export async function runCatalogRead<T>(
  controller: AbortController, owner: CatalogReader, task: (scope: CatalogReadScope) => Promise<T>,
): Promise<T> {
  const { signal } = controller;
  signal.throwIfAborted();
  const deadline = createHttpDeadline(catalogReadTimeoutMs);
  let active = true;
  let inFlight = false;
  let failure: { cause: unknown } | null = null;
  function fail(cause: unknown) {
    if (active && !failure) failure = { cause };
  }
  const expire = () => controller.abort(new Error("CATALOG_READ_TIMEOUT"));
  function requireLifetime() {
    if (!signal.aborted && deadline.remaining() <= 0) expire();
    signal.throwIfAborted();
  }
  function check() {
    if (!active) throw new Error("CATALOG_READ_RETIRED");
    requireLifetime();
    if (failure) throw failure.cause;
  }
  function refuse(cause: unknown): Promise<never> {
    fail(cause);
    const rejected = Promise.reject(cause);
    void rejected.catch(() => undefined);
    return rejected;
  }
  const read: CatalogReader = (...args) => {
    try {
      check();
      if (args[2] !== signal) throw new Error("CATALOG_READ_SCOPE");
      if (inFlight) throw new Error("CATALOG_READ_INCOMPLETE");
    } catch (cause) { return refuse(cause); }
    inFlight = true;
    // Claim the generation before invoking any potentially re-entrant port.
    const work = Promise.resolve().then(async () => {
      try {
        check();
        const page = await owner(...args);
        check();
        return page;
      } catch (cause) {
        fail(cause);
        throw cause;
      } finally {
        inFlight = false;
      }
    });
    void work.catch(() => undefined);
    return work;
  };
  let interrupt!: () => void;
  const interrupted = new Promise<never>((_resolve, reject) => {
    interrupt = () => reject(signal.reason);
    signal.addEventListener("abort", interrupt, { once: true });
  });
  const timer = setTimeout(expire, Math.ceil(deadline.remaining()));
  let outcome: { ok: true; value: T } | { ok: false; error: unknown };
  try {
    const result = await Promise.race([interrupted, Promise.resolve().then(() => {
      check();
      return task(Object.freeze({ read, check }));
    })]);
    check();
    if (inFlight) throw new Error("CATALOG_READ_INCOMPLETE");
    outcome = { ok: true, value: result };
  } catch (error) {
    outcome = { ok: false, error };
  } finally {
    active = false;
    clearTimeout(timer);
    signal.removeEventListener("abort", interrupt);
    // An unawaited or uncooperative read cannot publish a partial result or
    // extend this bounded review. Abort its actual transport signal.
    if (inFlight) controller.abort(new Error("CATALOG_READ_INCOMPLETE"));
  }
  // Scope retirement prevents further reads. Settlement still requires
  // the original lifetime, without reviving the retired scope.
  requireLifetime();
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}

// One consumer-side traversal boundary for interactive and complete catalog
// reads. The DSH SDK owns row, filter and cursor admission; the traversal owns
// the obligation to reject a continuation that disappeared between requests.
export async function readVerifiedCatalogPage(
  actorId: string, storeId: string, signal: AbortSignal, read: CatalogReader,
  options: { limit: number; cursor?: string } & CatalogSelectors,
): Promise<MerchantCatalogPage> {
  signal.throwIfAborted();
  const selection = { ...options };
  const response = await read(storeId, actorId, signal, { ...selection });
  signal.throwIfAborted();
  let page: MerchantCatalogPage;
  try {
    page = parseMerchantCatalogPage(response, actorId, storeId, selection);
  } catch (cause) {
    throw new Error("CATALOG_EXPORT_SCOPE", { cause });
  }
  if (selection.cursor !== undefined && page.items.length === 0) {
    throw new Error("CATALOG_EXPORT_SCOPE");
  }
  return page;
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
    const options = { ...selection, ...(cursor === undefined ? {} : { cursor }) };
    const page = await readVerifiedCatalogPage(actorId, storeId, signal, read, options);
    offers.push(...page.items);
    if (page.nextCursor === undefined) return offers;
    cursor = page.nextCursor;
  }
  throw new Error("CATALOG_EXPORT_LIMIT");
}
