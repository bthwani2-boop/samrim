import { type CustomerCartLine, isPublicOfferPriceYer, type PublicOffer } from "@bthwani/dsh";
import { formatExactYer } from "../../components/format-exact-yer";

/** Present owner-confirmed public prices and cart previews without mixing their wire formats. */
export function presentCatalogOffer(offer: PublicOffer, cartLine?: CustomerCartLine) {
  if (!isPublicOfferPriceYer(offer.priceYer)) throw new RangeError("INVALID_DSH_PRICE");
  const matchingLine = cartLine?.offerId === offer.id && cartLine.variantId === offer.variantId
    ? cartLine : undefined;
  const publicAmount = typeof offer.priceYer === "number" ? BigInt(offer.priceYer) : offer.priceYer;
  const priceText = matchingLine?.previewAvailable
    ? formatExactYer(matchingLine.previewUnitYer) + " ريال يمني — معاينة السلة"
    : formatExactYer(publicAmount) + " ريال يمني";

  return {
    priceText,
    quantity: matchingLine?.quantity ?? 0,
    canAdjustOffer: cartLine === undefined || matchingLine !== undefined,
  };
}
