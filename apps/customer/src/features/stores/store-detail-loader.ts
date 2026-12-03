import { isPublicId, type PublicOffer, type PublicPage, type PublicStoreDetail } from "@bthwani/dsh";
import { publicFailureCode, retainsPublicContinuation } from "../discovery/public-page";

export interface PublicStoreDetailResult {
  store: PublicStoreDetail;
  offers: PublicOffer[];
  nextCursor?: string | undefined;
  offersRevision?: number | undefined;
  offersError?: string;
}

export interface PublicStoreDetailState {
  scope: string;
  loading: boolean;
  store?: PublicStoreDetail | undefined;
  offers: PublicOffer[];
  offersRevision?: number | undefined;
  cursor?: string | undefined;
  more?: boolean;
  error?: string | undefined;
  offersError?: string | undefined;
}

/** Undefined is the directory; null is a malformed explicit link. */
export function readLinkedOffer(value: unknown): string | null | undefined {
  return value === undefined ? undefined : isPublicId(value) ? value : null;
}

type OfferSelection = PublicPage<PublicOffer> | { items: PublicOffer[]; revision?: never; nextCursor?: never };

type OffersOutcome =
  | { kind: "verified"; page: OfferSelection }
  | { kind: "failed"; code: string };


// Only an explicit temporary outage permits retrying a previously verified
// continuation. Any other failure requires a fresh Offer snapshot.
export function recoverPublicStoreDetail(
  state: PublicStoreDetailState,
  reason: unknown,
): PublicStoreDetailState {
  const code = publicFailureCode(reason);
  const empty = { scope: state.scope, loading: false, offers: [] };
  if (code === "NOT_FOUND") return { ...empty, error: code };

  if (retainsPublicContinuation(code)) {
    return { ...state, more: false, offersError: code };
  }

  return { ...empty, store: state.store, more: false, offersError: code };
}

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
