import { isPublicId, type PublicOffer, type PublicPage, type PublicStoreDetail } from "@bthwani/dsh";
import { publicFailureCode } from "../access/public-page-access";

export interface PublicStoreDetailResult {
  store: PublicStoreDetail;
  offers: readonly PublicOffer[];
  nextCursor?: string | undefined;
  offersRevision?: number | undefined;
  offersError?: string;
}

/** Undefined is the directory; null is a malformed explicit link. */
export function readLinkedOffer(value: unknown): string | null | undefined {
  return value === undefined ? undefined : isPublicId(value) ? value : null;
}

type OfferSelection = PublicPage<PublicOffer> | { items: PublicOffer[]; revision?: never; nextCursor?: never };

type OffersOutcome =
  | { kind: "verified"; page: OfferSelection }
  | { kind: "failed"; code: string };


// The Store and its first Offer page are separate owner reads. Observe both
// immediately: publication denial on either read must not wait for the other.
export async function resolvePublicStoreDetail(
  storeRequest: Promise<PublicStoreDetail>,
  offersRequest: Promise<OfferSelection>,
): Promise<PublicStoreDetailResult> {
  const offersOutcome = offersRequest.then<OffersOutcome, OffersOutcome>(
    (page) => ({ kind: "verified", page }),
    (reason: unknown) => {
      const code = publicFailureCode(reason);
      if (code === "NOT_FOUND") throw reason;
      return { kind: "failed", code };
    },
  );

  const [store, outcome] = await Promise.all([storeRequest, offersOutcome]);
  if (outcome.kind === "failed") {
    return { store, offers: [], offersError: outcome.code };
  }

  const { items, nextCursor, revision } = outcome.page;
  return { store, offers: items, nextCursor, offersRevision: revision };
}
