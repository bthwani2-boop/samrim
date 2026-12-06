import type { CustomerCartLine, PublicOffer } from "@bthwani/dsh";
import OfferCard from "./offer-card";
import { presentCatalogOffer } from "./price-format";

export default function StoreOffers({ offers, ownerOrigin, cartLines, adjustmentDisabled, onAdjust }: Readonly<{
  offers: readonly PublicOffer[];
  ownerOrigin: string;
  cartLines: readonly CustomerCartLine[];
  adjustmentDisabled: boolean;
  onAdjust?: ((offer: PublicOffer, direction: -1 | 1) => void) | undefined;
}>) {
  const linesByOffer = new Map(cartLines.map(line => [line.offerId, line]));
  return <>{offers.map(offer => {
    const presentation = presentCatalogOffer(offer, linesByOffer.get(offer.id));
    return <OfferCard key={offer.id}
      offer={offer}
      ownerOrigin={ownerOrigin}
      priceText={presentation.priceText}
      quantity={presentation.quantity}
      disabled={adjustmentDisabled}
      {...(onAdjust && offer.available && presentation.canAdjustOffer ? { onAdjust: (direction: -1 | 1) => onAdjust(offer, direction) } : {})} />;
  })}</>;
}
