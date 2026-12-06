import { captureJsonArray, captureJsonRecord } from "@bthwani/http-json";
import { type BrowserIdentitySession, isIdentityCredential } from "@bthwani/identity";
import { dshOperations } from "./generated/dsh-operations.ts";
import { DshPublicError } from "./owner-error.ts";
import { createBrowserDshAccess, privateOwnerRequest } from "./private-owner-request.ts";
import { isStoreRelation, type StoreRelation } from "./store-relation.ts";
import { isPublicId } from "./wire-values.ts";

export type PublicationReviewItem = {
  id: string;
  name: string;
  verticalId: string;
  cityActive: boolean;
  verticalActive: boolean;
  locationRecorded: boolean;
  registrationTermsRecorded: boolean;
  weeklyHoursRecorded: boolean;
  catalogRecorded: boolean;
};
export type PublicationReviewPage = {
  cityId: string;
  relation: StoreRelation;
  items: PublicationReviewItem[];
  nextCursor?: string;
};

const pageLimit = 20;
const booleanFields = [
  "cityActive", "verticalActive", "locationRecorded",
  "registrationTermsRecorded", "weeklyHoursRecorded", "catalogRecorded",
] as const;
const itemFields = ["id", "name", "verticalId", ...booleanFields];

function isScope(city: unknown, relation: unknown): boolean {
  return isPublicId(city) && isStoreRelation(relation);
}

export function publicationReviewCursorStoreId(
  cursor: unknown, city: string, relation: StoreRelation,
): string | undefined {
  if (typeof cursor !== "string" || !isScope(city, relation)) return;
  const prefix = `${city}.${relation}.`;
  if (!cursor.startsWith(prefix)) return;
  const storeId = cursor.slice(prefix.length);
  return isPublicId(storeId) ? storeId : undefined;
}

function isName(value: unknown): value is string {
  // Store creation uses Go Unicode whitespace, rune length and control checks.
  // BOM is not whitespace in Go; unpaired JS surrogates are not Unicode scalars.
  return typeof value === "string" && [...value].length <= 120
    && /\P{White_Space}/u.test(value) && !/[\p{Cc}\p{Cs}]/u.test(value);
}

function reviewItemFrom(input: unknown, previous: string): PublicationReviewItem | undefined {
  const value = captureJsonRecord(input, itemFields);
  if (!value || !isPublicId(value.id) || value.id <= previous ||
      !isName(value.name) || !isPublicId(value.verticalId) ||
      !booleanFields.every(key => typeof value[key] === "boolean")) return undefined;
  return {
    id: value.id, name: value.name, verticalId: value.verticalId,
    cityActive: value.cityActive as boolean,
    verticalActive: value.verticalActive as boolean,
    locationRecorded: value.locationRecorded as boolean,
    registrationTermsRecorded: value.registrationTermsRecorded as boolean,
    weeklyHoursRecorded: value.weeklyHoursRecorded as boolean,
    catalogRecorded: value.catalogRecorded as boolean,
  };
}

function publicationReviewPageFrom(
  input: unknown, city: string, relation: StoreRelation, after = "",
): PublicationReviewPage | undefined {
  const afterStoreId = after === "" ? "" : publicationReviewCursorStoreId(after, city, relation);
  if (!isScope(city, relation) || afterStoreId === undefined) return undefined;
  const value = captureJsonRecord(input, ["cityId", "relation", "items"], ["nextCursor"]);
  if (!value || value.cityId !== city || value.relation !== relation) return undefined;
  const rows = captureJsonArray(value.items, pageLimit);
  if (!rows) return undefined;

  // IDs are ASCII and the owner uses PostgreSQL C collation. Compare
  // captured rows, never read a caller-owned property or iterator twice.
  const items: PublicationReviewItem[] = [];
  let previous = afterStoreId;
  for (const raw of rows) {
    const item = reviewItemFrom(raw, previous);
    if (!item) return undefined;
    previous = item.id;
    items.push(item);
  }
  if (!Object.hasOwn(value, "nextCursor")) return { cityId: city, relation, items };
  const nextCursor = value.nextCursor;
  if (typeof nextCursor !== "string" || items.length !== pageLimit ||
      publicationReviewCursorStoreId(nextCursor, city, relation) !== previous) return undefined;
  return { cityId: city, relation, items, nextCursor };
}

/** Observed facts only: this projection never confers publication approval. */
export function isPublicationReviewPage(
  value: unknown, city: string, relation: StoreRelation, after = "",
): value is PublicationReviewPage {
  return publicationReviewPageFrom(value, city, relation, after) !== undefined;
}

function reviewPath(city: string, relation: StoreRelation, after?: string): string {
  if (!isScope(city, relation) || (after !== undefined && !publicationReviewCursorStoreId(after, city, relation))) {
    throw new DshPublicError(400, "INVALID_REQUEST");
  }
  const path = dshOperations.listOperatorStorePublicationReview.path
    .replace("{cityID}", city).replace("{relation}", relation);
  return after === undefined ? path : path + "?after=" + after;
}

function reviewPage(result: unknown, city: string, relation: StoreRelation, after?: string): PublicationReviewPage {
  const page = publicationReviewPageFrom(result, city, relation, after);
  if (!page) throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  return page;
}

export async function listOperatorStorePublicationReview(
  origin: string, city: string, relation: StoreRelation, bearer: string,
  after?: string, signal?: AbortSignal,
): Promise<PublicationReviewPage> {
  const path = reviewPath(city, relation, after);
  if (!isIdentityCredential(bearer)) throw new DshPublicError(401, "UNAUTHENTICATED");
  return reviewPage(await privateOwnerRequest(origin, path, bearer, "GET", undefined, signal), city, relation, after);
}

/** Direct publication evidence read using the existing owner grant lifecycle.
 * Neither the browser nor the projection authorizes publication. */
export function createBrowserOperatorPublicationReview(identityOrigin: string, origin: string, session: BrowserIdentitySession) {
  const { execute } = createBrowserDshAccess(identityOrigin, origin, session, ["operator"]);
  return (signal: AbortSignal, city: string, relation: StoreRelation, after?: string) =>
    execute(signal, "listOperatorStorePublicationReview", reviewPath(city, relation, after), undefined,
      raw => reviewPage(raw, city, relation, after));
}
