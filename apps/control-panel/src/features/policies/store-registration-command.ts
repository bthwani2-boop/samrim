import { isOperatorStoreRegistrationPolicy, isPublicId, isStoreRegistrationPolicyHistoryPage, matchesOperatorStoreRegistrationChange, type OperatorStoreRegistrationChange, type OperatorStoreRegistrationPolicy, type OperatorStoreRegistrationPolicyHistoryPage, prepareOperatorStoreRegistrationChange, type StoreRegistrationRelation } from "@bthwani/dsh";
import { parseJSONDocument } from "@bthwani/http-json";
import type { BrowserIdentitySession } from "@bthwani/identity";
import { isIdentityActorId } from "@bthwani/identity";
import { policyLifetime, policyOwner, policyRecord, requestPolicyOwner } from "./policy-owner-web.ts";

export type RegistrationPolicyResult =
  | { status: "confirmed"; current: OperatorStoreRegistrationPolicy; replay: boolean; superseded: boolean }
  | { status: "conflict" | "denied" | "rejected" | "unknown" };

type RegistrationOverviewEntry =
  | { status: "current"; policy: OperatorStoreRegistrationPolicy }
  | { status: "unavailable" };
export type RegistrationOverview = Record<StoreRegistrationRelation, RegistrationOverviewEntry>;

export type PendingRegistrationPolicy = {
  cityId: string;
  relation: StoreRegistrationRelation;
  change: OperatorStoreRegistrationChange;
};
type RecoveryStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const historyLimit = 10;

function validLocation(city: unknown, relation: unknown): boolean {
  return isPublicId(city)
    && (relation === "MARKETPLACE" || relation === "DIRECT");
}
function actorBinding(actor: string): string {
  if (!isIdentityActorId(actor)) throw new Error("Invalid registration policy scope");
  return encodeURIComponent(actor);
}
function assertScope(cityId: string, relation: StoreRegistrationRelation, actorId: string): void {
  if (!validLocation(cityId, relation)) throw new Error("Invalid registration policy scope");
  actorBinding(actorId);
}
function validCursor(value: unknown): value is string {
  return typeof value === "string" && /^[1-9][0-9]{0,18}$/u.test(value)
    && BigInt(value) <= 9223372036854775807n;
}
export function parseRegistrationPolicy(
  value: unknown, cityId: string, relation: StoreRegistrationRelation,
): OperatorStoreRegistrationPolicy | null {
  return validLocation(cityId, relation) && isOperatorStoreRegistrationPolicy(value, cityId, relation) ? value : null;
}
export async function readStoreRegistrationPolicy(
  cityId: string, relation: StoreRegistrationRelation, session: BrowserIdentitySession, signal?: AbortSignal,
): Promise<OperatorStoreRegistrationPolicy> {
  assertScope(cityId, relation, session.actorId);
  const policy = parseRegistrationPolicy((await policyOwner(session).registration(cityId, relation, policyLifetime(signal))).value, cityId, relation);
  if (!policy) throw new Error("DSH policy owner response invalid");
  return policy;
}
export async function readRegistrationOverview(cityId: string, session: BrowserIdentitySession, signal?: AbortSignal): Promise<RegistrationOverview> {
  if (!isPublicId(cityId)) throw new Error("Invalid DSH city");
  actorBinding(session.actorId);
  const read = async (relation: StoreRegistrationRelation): Promise<RegistrationOverviewEntry> => {
    try {
      return { status: "current", policy: await readStoreRegistrationPolicy(cityId, relation, session, signal) };
    } catch { return { status: "unavailable" }; }
  };
  const [MARKETPLACE, DIRECT] = await Promise.all([read("MARKETPLACE"), read("DIRECT")]);
  return { MARKETPLACE, DIRECT };
}
export async function readRegistrationHistory(
  cityId: string, relation: StoreRegistrationRelation, session: BrowserIdentitySession, beforeVersion?: string, signal?: AbortSignal,
): Promise<OperatorStoreRegistrationPolicyHistoryPage> {
  if (beforeVersion !== undefined && !validCursor(beforeVersion)) throw new Error("Invalid DSH history scope");
  assertScope(cityId, relation, session.actorId);
  const result = (await policyOwner(session).registrationHistory(cityId, relation, policyLifetime(signal), historyLimit, beforeVersion)).value;
  if (!isStoreRegistrationPolicyHistoryPage(result, cityId, relation, historyLimit, beforeVersion)) {
    throw new Error("DSH policy audit owner response invalid or cursor mismatch");
  }
  return result;
}
export function matchesPendingPolicy(
  policy: OperatorStoreRegistrationPolicy, actorId: string, change: OperatorStoreRegistrationChange,
): boolean {
  return matchesOperatorStoreRegistrationChange(policy, change, actorId);
}

/** A detached command is reconciled only against admitted receipts and current owner evidence. */
export async function reconcileRegistrationPolicy(
  cityId: string, relation: StoreRegistrationRelation,
  session: BrowserIdentitySession, change: OperatorStoreRegistrationChange, signal?: AbortSignal,
): Promise<RegistrationPolicyResult> {
  const actorId = session.actorId;
  const lifetime = policyLifetime(signal);
  let submitted: Readonly<OperatorStoreRegistrationChange>;
  try {
    assertScope(cityId, relation, session.actorId);
    submitted = prepareOperatorStoreRegistrationChange(change);
  } catch { return { status: "rejected" }; }
  try {
    const owner = policyOwner(session);
    const reply = await requestPolicyOwner(() => owner.replaceRegistration(cityId, relation, submitted, lifetime));
    if (reply.status === 409) return { status: "conflict" };
    if (reply.status === 401 || reply.status === 403) return { status: "denied" };
    if (reply.status === 400) return { status: "rejected" };
    const envelope = reply.document;
    if (!policyRecord(envelope) || Object.keys(envelope).length !== 2 || typeof envelope.replay !== "boolean") return { status: "unknown" };
    const committed = parseRegistrationPolicy(envelope.policy, cityId, relation);
    if (!committed || !matchesPendingPolicy(committed, actorId, submitted)) return { status: "unknown" };
    const current = await readStoreRegistrationPolicy(cityId, relation, session, lifetime);
    if (current.version < committed.version
      || (current.version === committed.version && (!matchesPendingPolicy(current, actorId, submitted)
        || current.updatedAt !== committed.updatedAt))) return { status: "unknown" };
    return { status: "confirmed", current, replay: envelope.replay, superseded: current.version > committed.version };
  } catch { return { status: "unknown" }; }
}
function recoveryKey(actorId: string): string {
  return "bthwani:store-registration-policy:pending:" + actorBinding(actorId);
}
function pendingSnapshot(value: unknown): PendingRegistrationPolicy {
  if (!policyRecord(value)) throw new Error("Invalid pending registration policy");
  const fields = Object.getOwnPropertyDescriptors(value);
  const keys = ["cityId", "relation", "change"] as const;
  if (Reflect.ownKeys(fields).length !== keys.length || !keys.every(key =>
    Object.hasOwn(fields, key) && fields[key]?.enumerable && Object.hasOwn(fields[key], "value"))) {
    throw new Error("Invalid pending registration policy");
  }
  const cityId: unknown = fields.cityId?.value;
  const relation: unknown = fields.relation?.value;
  if (!isPublicId(cityId) ||
    (relation !== "MARKETPLACE" && relation !== "DIRECT")) throw new Error("Invalid pending registration policy");
  try {
    return Object.freeze({ cityId, relation, change: prepareOperatorStoreRegistrationChange(fields.change?.value) });
  } catch { throw new Error("Invalid pending registration policy"); }
}
export function readPendingRegistrationPolicy(storage: RecoveryStorage, actorId: string): PendingRegistrationPolicy | null {
  const raw = storage.getItem(recoveryKey(actorId));
  return raw === null ? null : pendingSnapshot(parseJSONDocument(raw, "integer"));
}
function samePending(a: PendingRegistrationPolicy, b: PendingRegistrationPolicy): boolean {
  return a.cityId === b.cityId && a.relation === b.relation
    && a.change.operationId === b.change.operationId && a.change.expectedVersion === b.change.expectedVersion
    && a.change.enabled === b.change.enabled && a.change.termsVersion === b.change.termsVersion
    && a.change.termsText === b.change.termsText && a.change.reason === b.change.reason;
}
export function savePendingRegistrationPolicy(storage: RecoveryStorage, actorId: string, pending: PendingRegistrationPolicy): void {
  const key = recoveryKey(actorId);
  const submitted = pendingSnapshot(pending);
  const existing = readPendingRegistrationPolicy(storage, actorId);
  if (existing && !samePending(existing, submitted)) throw new Error("Another registration policy command is pending");
  storage.setItem(key, JSON.stringify(submitted));
}
export function clearPendingRegistrationPolicy(storage: RecoveryStorage, actorId: string, pending: PendingRegistrationPolicy): void {
  const key = recoveryKey(actorId);
  const submitted = pendingSnapshot(pending);
  const existing = readPendingRegistrationPolicy(storage, actorId);
  if (!existing || !samePending(existing, submitted)) throw new Error("Pending registration policy mismatch");
  storage.removeItem(key);
}
