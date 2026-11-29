import { isPublicOfferPriceYer, type PublicOffer } from "@bthwani/dsh";
import { formatExactYer } from "../../components/format-exact-yer";

/** Formats a positive, DSH-confirmed price without changing or recalculating it. */
export function formatPublicPriceYer(priceYer: PublicOffer["priceYer"]): string {
  if (!isPublicOfferPriceYer(priceYer)) throw new RangeError("INVALID_DSH_PRICE");
  return `${formatExactYer(typeof priceYer === "number" ? BigInt(priceYer) : priceYer)} ريال يمني`;
}
