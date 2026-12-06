import { type CityStoreOperationalPolicy as CityPolicy, type CityStoreOperationalPolicyChange as CityPolicyChange, type CityStoreOperationalPolicyHistoryPage, isCityStoreOperationalPolicy, isCityStoreOperationalPolicyHistoryPage, isPublicId, matchesCityStoreOperationalPolicyChange, prepareCityStoreOperationalPolicyChange } from "@bthwani/dsh";
import { parseJSONDocument } from "@bthwani/http-json";
import type { BrowserIdentitySession } from "@bthwani/identity";
import { isIdentityActorId } from "@bthwani/identity";
import { policyLifetime, policyOwner, policyRecord, requestPolicyOwner } from "./policy-owner-web.ts";

export type { CityStoreOperationalPolicy as CityPolicy, CityStoreOperationalPolicyChange as CityPolicyChange } from "@bthwani/dsh";

export function parseCityPolicy(value: unknown, cityId: string): CityPolicy | null {
  return isCityStoreOperationalPolicy(value, cityId) ? value : null;
}
type CommandResult =
  | { status: "confirmed"; current: CityPolicy; replay: boolean; superseded: boolean }
  | { status: "conflict" | "denied" | "rejected" | "unknown" };

function validScope(city: string, actorId: string): boolean {
  return isPublicId(city) && isIdentityActorId(actorId);
}
function validCursor(value: unknown): value is string {
  return typeof value === "string" && /^[1-9][0-9]{0,15}$/u.test(value) && Number.isSafeInteger(Number(value));
}

export type PendingCityPolicy = Readonly<{ cityId: string; change: Readonly<CityPolicyChange> }>;
type RecoveryStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function recoveryKey(actorId: string): string {
  if (!isIdentityActorId(actorId)) throw new Error("INVALID_POLICY_RECOVERY_SCOPE");
  return "bthwani:city-operational-policy:pending:" + encodeURIComponent(actorId);
}
function pendingSnapshot(value: unknown): PendingCityPolicy {
  if (!policyRecord(value)) throw new Error("INVALID_PENDING_POLICY");
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Reflect.ownKeys(descriptors).length !== 2 ||
      !["cityId", "change"].every(key => Object.hasOwn(descriptors, key) && descriptors[key]?.enumerable &&
        Object.hasOwn(descriptors[key], "value"))) throw new Error("INVALID_PENDING_POLICY");
  const cityId: unknown = descriptors.cityId?.value;
  if (!isPublicId(cityId)) throw new Error("INVALID_PENDING_POLICY");
  return Object.freeze({ cityId, change: prepareCityStoreOperationalPolicyChange(descriptors.change?.value) });
}
export function readPendingCityPolicy(storage: RecoveryStorage, actorId: string): PendingCityPolicy | null {
  const raw = storage.getItem(recoveryKey(actorId));
  return raw === null ? null : pendingSnapshot(parseJSONDocument(raw, "integer"));
}
function samePending(left: PendingCityPolicy, right: PendingCityPolicy): boolean {
  return left.cityId === right.cityId &&
    JSON.stringify(left.change) === JSON.stringify(right.change);
}
export function savePendingCityPolicy(storage: RecoveryStorage, actorId: string, value: PendingCityPolicy): PendingCityPolicy {
  const next = pendingSnapshot(value);
  const previous = readPendingCityPolicy(storage, actorId);
  if (previous && !samePending(previous, next)) throw new Error("PENDING_POLICY_EXISTS");
  storage.setItem(recoveryKey(actorId), JSON.stringify(next));
  return next;
}
export function clearPendingCityPolicy(storage: RecoveryStorage, actorId: string, value: PendingCityPolicy): void {
  const previous = readPendingCityPolicy(storage, actorId);
  if (!previous || !samePending(previous, pendingSnapshot(value))) throw new Error("PENDING_POLICY_MISMATCH");
  storage.removeItem(recoveryKey(actorId));
}

export async function reconcileCityPolicy(
  city: string, session: BrowserIdentitySession, change: CityPolicyChange, signal?: AbortSignal,
): Promise<CommandResult> {
  if (!validScope(city, session.actorId)) return { status: "rejected" };
  const actorId = session.actorId;
  const owner = policyOwner(session);
  const lifetime = policyLifetime(signal);
  let submitted: Readonly<CityPolicyChange>;
  try { submitted = prepareCityStoreOperationalPolicyChange(change); }
  catch { return { status: "rejected" }; }
  try {
    const reply = await requestPolicyOwner(() => owner.replaceOperational(city, submitted, lifetime));
    if (lifetime.aborted) return { status: "unknown" };
    if (reply.status === 409) return { status: "conflict" };
    if (reply.status === 401 || reply.status === 403) return { status: "denied" };
    if (reply.status === 400) return { status: "rejected" };
    const result = reply.document;
    if (!policyRecord(result) || Object.keys(result).length !== 2 || typeof result.replay !== "boolean") return { status: "unknown" };
    const committed = parseCityPolicy(result.policy, city);
    if (!committed || !matchesCityStoreOperationalPolicyChange(committed, submitted, actorId)) return { status: "unknown" };

    const verify = await requestPolicyOwner(() => owner.operational(city, lifetime));
    const current = verify.status === 200 ? parseCityPolicy(verify.document, city) : null;
    if (lifetime.aborted || !current || current.version < committed.version ||
      (current.version === committed.version && (!matchesCityStoreOperationalPolicyChange(current, submitted, actorId) ||
        current.updatedAt !== committed.updatedAt))) return { status: "unknown" };
    return { status: "confirmed", current, replay: result.replay, superseded: current.version > committed.version };
  } catch { return { status: "unknown" }; }
}
export async function readCityPolicyHistory(
  city: string, session: BrowserIdentitySession, beforeVersion?: string, signal?: AbortSignal,
): Promise<CityStoreOperationalPolicyHistoryPage> {
  if (!validScope(city, session.actorId) || (beforeVersion !== undefined && !validCursor(beforeVersion))) {
    throw new Error("INVALID_HISTORY_SCOPE");
  }
  const lifetime = policyLifetime(signal);
  const reply = await requestPolicyOwner(() => policyOwner(session).operationalHistory(city, lifetime, 10, beforeVersion));
  if (reply.status !== 200 || lifetime.aborted) throw new Error("HISTORY_UNAVAILABLE");
  if (!isCityStoreOperationalPolicyHistoryPage(reply.document, city, 10, beforeVersion)) {
    throw new Error("INVALID_HISTORY_RESPONSE");
  }
  return reply.document;
}
