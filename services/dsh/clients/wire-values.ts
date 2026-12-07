import { isIdentityActorId } from "@bthwani/identity";
import { isStoreRelation, type StoreRelation } from "./store-relation.ts";

/** Bound the UTF-8 representation without allocating an encoded copy or
 * requiring browser-only globals in native clients. Lone surrogates have
 * no valid UTF-8 representation and must not be silently replaced.
 */
export function utf8Within(value: string, maxBytes: number): boolean {
  if (value.length > maxBytes) return false;
  let bytes = 0;
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (character.length === 2) bytes += 4;
    else if (code >= 0xd800 && code <= 0xdfff) return false;
    else bytes += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : 3;
    if (bytes > maxBytes) return false;
  }
  return true;
}

/** Match Go strings.TrimSpace (Unicode White_Space, including NEL but not BOM).
 * Scan each edge once; never rescan interior whitespace or normalize the body.
 * Callers retain their own scalar limits and forbidden-character rules.
 */
export function trimOwnerWhitespace(value: string): string {
  const whitespace = /\p{White_Space}/u;
  let start = 0;
  let end = value.length;
  while (start < end && whitespace.test(value.charAt(start))) start++;
  while (end > start && whitespace.test(value.charAt(end - 1))) end--;
  return value.slice(start, end);
}

/** DSH OpenAPI PublicId, also valid in HTML pattern UnicodeSets mode. */
export const publicIdInputPattern = String.raw`[a-z0-9\-]{1,64}`;
const publicIdPattern = new RegExp("^(?:" + publicIdInputPattern + ")$");

/** Primitive ASCII identifier, not resource authorization. */
export function isPublicId(value: unknown): value is string {
  return typeof value === "string" && publicIdPattern.test(value);
}

/** DSH command and import identity syntax; no authority is conveyed by an ID. */
export function isDshOperationId(value: unknown): value is string {
  return typeof value === "string" && value.length >= 8 && value.length <= 128 && !/[^A-Za-z0-9._-]/.test(value);
}

/** Bounded wire alphabet only; the issuing operation still owns cursor scope. */
export function isDshOpaqueCursor(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 512 && !/[^A-Za-z0-9_-]/.test(value);
}

/** Exact whole-YER string domain of PositiveInt64Yer/NonnegativeInt64Yer.
 * Not a payable quote or a wider advisory subtotal. */
export const maxDshInt64Yer = 9223372036854775807n;
export function isDshInt64Yer(value: unknown, allowZero = false): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 19 &&
    !/[^0-9]/.test(value) &&
    (value[0] !== "0" || (allowZero && value === "0")) &&
    BigInt(value) <= maxDshInt64Yer;
}

/** Exclusive positive version cursor in the owner's signed bigint domain. */
export function isDshInt64VersionCursor(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 19 &&
    value[0] !== "0" && !/[^0-9]/.test(value) && BigInt(value) <= 9223372036854775807n;
}

/** Version cursors for projections whose wire versions are safe JS integers. */
export function isDshSafeVersionCursor(value: unknown): value is string {
  return isDshInt64VersionCursor(value) && BigInt(value) <= BigInt(Number.MAX_SAFE_INTEGER);
}

const idRule = /^addr-[a-f0-9]{32}$/;
export function isCustomerAddressId(value: unknown): value is string {
  return typeof value === "string" && idRule.test(value);
}

const employeeId = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export function isCompanyEmployeeId(value: unknown): value is string {
  return typeof value === "string" && employeeId.test(value);
}

// Order stage selectors shared by the owner client and its browser transport.
export const orderInitialStages = ["CREATED", "MERCHANT_ACCEPTED", "PREPARING"] as const;
export const orderReadyStages = {
  BTHWANI_CAPTAIN: "READY_FOR_DISPATCH",
  PARTNER_CAPTAIN: "READY_FOR_STORE_CAPTAIN",
  CUSTOMER_PICKUP: "READY_FOR_PICKUP",
} as const;
export type OrderStageMode = keyof typeof orderReadyStages;
export type OrderStage = (typeof orderInitialStages)[number] | (typeof orderReadyStages)[OrderStageMode];
export function isOrderStageScope(mode: unknown, stage: unknown): boolean {
  return typeof mode === "string" && Object.hasOwn(orderReadyStages, mode) &&
    ((orderInitialStages as readonly unknown[]).includes(stage) || stage === orderReadyStages[mode as OrderStageMode]);
}

const eventPrefix = "captain-standing-";
export function isNotificationId(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (/^order-ready-[a-f0-9]{32}$/.test(value)) return true;
  if (!/^captain-standing-[1-9][0-9]{0,18}$/.test(value)) return false;
  const version = BigInt(value.slice(eventPrefix.length));
  return version >= 2n && version <= 9223372036854775807n;
}

export function isOrderId(value: unknown): value is string {
  return typeof value === "string" && value.length === 38 && /^order-[a-f0-9]{32}$/.test(value);
}

export function isCaptainStandingActorId(value: unknown): value is string {
  return isIdentityActorId(value) && value !== "." && value !== ".." && !/[/\\]/.test(value);
}

export function publicationReviewCursorStoreId(
  cursor: unknown, city: string, relation: StoreRelation,
): string | undefined {
  if (typeof cursor !== "string" || !isPublicId(city) || !isStoreRelation(relation)) return;
  const prefix = `${city}.${relation}.`;
  if (!cursor.startsWith(prefix)) return;
  const storeId = cursor.slice(prefix.length);
  return isPublicId(storeId) ? storeId : undefined;
}
