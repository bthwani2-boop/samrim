import type { MerchantCatalogOffer, MerchantCatalogPage, MerchantCatalogStatus } from "@bthwani/dsh";

export type CatalogSelectors = { query?: string; status?: MerchantCatalogStatus };
export type CatalogReader = (
  storeId: string, actorId: string, signal: AbortSignal,
  options: { limit: number; cursor?: string } & CatalogSelectors,
) => Promise<MerchantCatalogPage>;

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
    ...(selectors.query ? { query: selectors.query } : {}),
    ...(selectors.status ? { status: selectors.status } : {}),
  };
  const offers: MerchantCatalogOffer[] = [];
  let cursor: string | undefined;

  while (offers.length < maxRows) {
    signal.throwIfAborted();
    const page = await read(storeId, actorId, signal, {
      ...selection, ...(cursor === undefined ? {} : { cursor }),
    });
    signal.throwIfAborted();

    const { items, nextCursor } = page;
    if (page.actorId !== actorId || page.storeId !== storeId || items.length > pageSize ||
      (cursor !== undefined && items.length === 0)) {
      throw new Error("CATALOG_EXPORT_SCOPE");
    }

    let last = cursor ?? "";
    for (const item of items) {
      if (item.storeId !== storeId || item.id <= last) throw new Error("CATALOG_EXPORT_SCOPE");
      last = item.id;
    }
    if (nextCursor !== undefined && (items.length !== pageSize || nextCursor !== last)) {
      throw new Error("CATALOG_EXPORT_SCOPE");
    }

    offers.push(...items);
    if (nextCursor === undefined) return offers;
    cursor = nextCursor;
  }
  throw new Error("CATALOG_EXPORT_LIMIT");
}
