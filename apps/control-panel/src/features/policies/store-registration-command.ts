import { createBrowserOperatorPolicies, isDshInt64VersionCursor, isPublicId, type OperatorStoreRegistrationChange, type OperatorStoreRegistrationPolicy, type OperatorStoreRegistrationPolicyHistoryPage, prepareOperatorStoreRegistrationChange, type StoreRegistrationRelation } from "@bthwani/dsh";
import type { BrowserIdentitySession } from "@bthwani/identity";
import { isIdentityActorId } from "@bthwani/identity";
import { createPendingCommandRecovery } from "../command-recovery/pending-command.ts";
import { operatorOwnerOrigins } from "../session/operator-topology.ts";
import { confirmsPolicyReadback, policyLifetime, requestPolicyOwner } from "./policy-owner-web.ts";

export type RegistrationPolicyResult =
  | { status: "confirmed"; current: OperatorStoreRegistrationPolicy; replay: boolean; superseded: boolean }
  | { status: "conflict" | "denied" | "rejected" | "unknown" };

type RegistrationOverviewEntry =
  | { status: "current"; policy: OperatorStoreRegistrationPolicy }
  | { status: "unavailable" };
export type RegistrationOverview = Record<StoreRegistrationRelation, RegistrationOverviewEntry>;

type PendingRegistrationPolicy = {
  cityId: string;
  relation: StoreRegistrationRelation;
  change: OperatorStoreRegistrationChange;
};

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
export async function readStoreRegistrationPolicy(
  cityId: string, relation: StoreRegistrationRelation, session: BrowserIdentitySession, signal?: AbortSignal,
): Promise<OperatorStoreRegistrationPolicy> {
  assertScope(cityId, relation, session.actorId);
  const lifetime = policyLifetime(signal);
  const result = await createBrowserOperatorPolicies(operatorOwnerOrigins.identity, operatorOwnerOrigins.dsh, session).registration(cityId, relation, lifetime);
  if (lifetime.aborted) throw new Error("DSH policy owner response stale");
  return result.value;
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
  if (beforeVersion !== undefined && !isDshInt64VersionCursor(beforeVersion)) throw new Error("Invalid DSH history scope");
  assertScope(cityId, relation, session.actorId);
  const lifetime = policyLifetime(signal);
  const result = await createBrowserOperatorPolicies(operatorOwnerOrigins.identity, operatorOwnerOrigins.dsh, session).registrationHistory(cityId, relation, lifetime, historyLimit, beforeVersion);
  if (lifetime.aborted) throw new Error("DSH policy history stale");
  return result.value;
}

/** A detached command is reconciled only against admitted receipts and current owner evidence. */
export async function reconcileRegistrationPolicy(
  cityId: string, relation: StoreRegistrationRelation,
  session: BrowserIdentitySession, change: OperatorStoreRegistrationChange, signal?: AbortSignal,
): Promise<RegistrationPolicyResult> {
  const lifetime = policyLifetime(signal);
  let submitted: Readonly<OperatorStoreRegistrationChange>;
  try {
    assertScope(cityId, relation, session.actorId);
    submitted = prepareOperatorStoreRegistrationChange(change);
  } catch { return { status: "rejected" }; }
  try {
    const owner = createBrowserOperatorPolicies(operatorOwnerOrigins.identity, operatorOwnerOrigins.dsh, session);
    const reply = await requestPolicyOwner(() => owner.replaceRegistration(cityId, relation, submitted, lifetime));
    if (lifetime.aborted) return { status: "unknown" };
    if (reply.status !== 200) return { status: reply.status === 409 ? "conflict" : reply.status === 400 ? "rejected" : "denied" };
    const envelope = reply.document;
    const committed = envelope.policy;
    const current = await readStoreRegistrationPolicy(cityId, relation, session, lifetime);
    if (!confirmsPolicyReadback(committed, current, lifetime)) return { status: "unknown" };
    return { status: "confirmed", current, replay: envelope.replay, superseded: current.version > committed.version };
  } catch { return { status: "unknown" }; }
}
function recoveryKey(actorId: string): string {
  return "bthwani:store-registration-policy:pending:" + actorBinding(actorId);
}
function pendingSnapshot(value: unknown): PendingRegistrationPolicy {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Invalid pending registration policy");
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) throw new Error("Invalid pending registration policy");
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
export function registrationPolicyRecovery(actorId: string) {
  return createPendingCommandRecovery(recoveryKey(actorId), pendingSnapshot);
}
