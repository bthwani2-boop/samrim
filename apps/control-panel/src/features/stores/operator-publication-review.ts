import { createBrowserOperatorPublicationReview, DshPublicError, dshDevelopmentBrowserOrigin } from "@bthwani/dsh";
import type { BrowserOperatorWorkspaceAccess } from "@bthwani/identity";
import { identityDevelopmentBrowserOrigin } from "@bthwani/identity";
import { isReviewStoreInScope, parsePublicationReviewScope } from "./publication-review-query";

export async function readOperatorPublicationReview(
  input: Record<string, string | string[] | undefined>, access: BrowserOperatorWorkspaceAccess, signal: AbortSignal, storeId?: string,
) {
  if (!access?.grants.includes("merchant")) return { kind: "denied" } as const;
  const scope = parsePublicationReviewScope(input);
  if (!scope || (storeId !== undefined && !isReviewStoreInScope(storeId, scope))) return { kind: "invalid" } as const;
  if (!scope.city) return { kind: "unselected", scope } as const;
  try {
    const page = (await createBrowserOperatorPublicationReview(identityDevelopmentBrowserOrigin, dshDevelopmentBrowserOrigin, access.session)(signal, scope.city, scope.relation, scope.after)).value;
    return { kind: "ready", scope, page } as const;
  } catch (error) {
    if (error instanceof DshPublicError && (error.status === 401 || error.status === 403)) return { kind: "denied" } as const;
    return { kind: "unavailable", scope } as const;
  }
}
