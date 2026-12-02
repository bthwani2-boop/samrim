import type { CustomerCart, CustomerCartLine, CustomerCartMerchandiseEstimate } from "@bthwani/dsh";

type CartPreviewLine = Pick<CustomerCartLine, "previewUnitYer" | "quantity" | "previewAvailable">;

// DSH owns price truth. This is only a read-only, exact YER rendering aid.
export function previewLineSubtotalYer(line: CartPreviewLine): bigint {
  return BigInt(line.previewUnitYer) * BigInt(line.quantity);
}

export function summarizeCartPreview(lines: readonly CartPreviewLine[]) {
  let availableSubtotalYer = 0n;
  let unavailableLines = 0;
  for (const line of lines) {
    if (!line.previewAvailable) {
      unavailableLines++;
      continue;
    }
    availableSubtotalYer += previewLineSubtotalYer(line);
  }
  return { availableSubtotalYer, unavailableLines };
}

export function matchCartMerchandiseLines(cart: CustomerCart, estimate: CustomerCartMerchandiseEstimate) {
  if (estimate.actorId !== cart.actorId || estimate.storeId !== cart.storeId ||
      estimate.cartVersion !== cart.version || estimate.checkoutReady !== false ||
      cart.lines.length === 0 || estimate.lines.length !== cart.lines.length) return null;

  const pricesByOffer = new Map(estimate.lines.map(line => [line.offerId, line]));
  if (pricesByOffer.size !== estimate.lines.length) return null;
  const matched = new Set<string>();
  for (const line of cart.lines) {
    const priced = pricesByOffer.get(line.offerId);
    if (!priced || matched.has(line.offerId) || priced.variantId !== line.variantId || priced.quantity !== line.quantity) return null;
    matched.add(line.offerId);
  }
  return pricesByOffer;
}
