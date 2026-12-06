import { createBrowserOperatorPolicies, dshDevelopmentBrowserOrigin, isDshInt64VersionCursor, isPublicId, isStoreRelation, type OperatorStoreRegistrationChange, type OperatorStoreRegistrationPolicy, type OperatorStoreRegistrationPolicyHistoryPage, prepareOperatorStoreRegistrationChange, type StoreRelation } from "@bthwani/dsh";
import { captureJsonRecord } from "@bthwani/http-json";
import type { BrowserIdentitySession } from "@bthwani/identity";
import { identityDevelopmentBrowserOrigin, isIdentityActorId } from "@bthwani/identity";
import { dshCommandLifetime } from "../command-recovery/dsh-command-settlement.ts";
import { createPendingCommandRecovery } from "../command-recovery/pending-command.ts";
import { reconcilePolicyReceipt } from "./policy-reconciliation.ts";

export type RegistrationPolicyResult =
  | { status: "confirmed"; current: OperatorStoreRegistrationPolicy; replay: boolean; superseded: boolean }
  | { status: "conflict" | "denied" | "rejected" | "unknown" };

type RegistrationOverviewEntry =
  | { status: "current"; policy: OperatorStoreRegistrationPolicy }
  | { status: "unavailable" };
export type RegistrationOverview = Record<StoreRelation, RegistrationOverviewEntry>;

type PendingRegistrationPolicy = {
  cityId: string;
  relation: StoreRelation;
  change: OperatorStoreRegistrationChange;
};

const historyLimit = 10;

function validLocation(city: unknown, relation: unknown): boolean {
  return isPublicId(city)
    && isStoreRelation(relation);
}
function actorBinding(actor: string): string {
  if (!isIdentityActorId(actor)) throw new Error("Invalid registration policy scope");
  return encodeURIComponent(actor);
}
function assertScope(cityId: string, relation: StoreRelation, actorId: string): void {
  if (!validLocation(cityId, relation)) throw new Error("Invalid registration policy scope");
  actorBinding(actorId);
}
export async function readStoreRegistrationPolicy(
  cityId: string, relation: StoreRelation, session: BrowserIdentitySession, signal?: AbortSignal,
): Promise<OperatorStoreRegistrationPolicy> {
  assertScope(cityId, relation, session.actorId);
  const lifetime = dshCommandLifetime("store-policy", session, signal);
  lifetime.requireCurrent();
  const result = await createBrowserOperatorPolicies(identityDevelopmentBrowserOrigin, dshDevelopmentBrowserOrigin, session).registration(cityId, relation, lifetime.signal);
  lifetime.admit(result.expiresAt);
  return result.value;
}
export async function readRegistrationOverview(cityId: string, session: BrowserIdentitySession, signal?: AbortSignal): Promise<RegistrationOverview> {
  if (!isPublicId(cityId)) throw new Error("Invalid DSH city");
  actorBinding(session.actorId);
  const read = async (relation: StoreRelation): Promise<RegistrationOverviewEntry> => {
    try {
      return { status: "current", policy: await readStoreRegistrationPolicy(cityId, relation, session, signal) };
    } catch { return { status: "unavailable" }; }
  };
  const [MARKETPLACE, DIRECT] = await Promise.all([read("MARKETPLACE"), read("DIRECT")]);
  return { MARKETPLACE, DIRECT };
}
export async function readRegistrationHistory(
  cityId: string, relation: StoreRelation, session: BrowserIdentitySession, beforeVersion?: string, signal?: AbortSignal,
): Promise<OperatorStoreRegistrationPolicyHistoryPage> {
  if (beforeVersion !== undefined && !isDshInt64VersionCursor(beforeVersion)) throw new Error("Invalid DSH history scope");
  assertScope(cityId, relation, session.actorId);
  const lifetime = dshCommandLifetime("store-policy", session, signal);
  lifetime.requireCurrent();
  const result = await createBrowserOperatorPolicies(identityDevelopmentBrowserOrigin, dshDevelopmentBrowserOrigin, session).registrationHistory(cityId, relation, lifetime.signal, historyLimit, beforeVersion);
  lifetime.admit(result.expiresAt);
  return result.value;
}

/** A detached command is reconciled only against admitted receipts and current owner evidence. */
export async function reconcileRegistrationPolicy(
  cityId: string, relation: StoreRelation,
  session: BrowserIdentitySession, change: OperatorStoreRegistrationChange, lifetime: ReturnType<typeof dshCommandLifetime>,
): Promise<RegistrationPolicyResult> {
  if (lifetime.scope !== "store-policy" || lifetime.session !== session) return { status: "unknown" };
  let submitted: Readonly<OperatorStoreRegistrationChange>;
  try {
    assertScope(cityId, relation, session.actorId);
    submitted = prepareOperatorStoreRegistrationChange(change);
  } catch { return { status: "rejected" }; }
  try {
    const owner = createBrowserOperatorPolicies(identityDevelopmentBrowserOrigin, dshDevelopmentBrowserOrigin, session);
    const result = await reconcilePolicyReceipt(lifetime,
      () => owner.replaceRegistration(cityId, relation, submitted, lifetime.signal),
      () => owner.registration(cityId, relation, lifetime.signal));
    return result.status === "confirmed" ? result : { status: result.status };
  } catch { return { status: "unknown" }; }
}
function recoveryKey(actorId: string): string {
  return "bthwani:store-registration-policy:pending:" + actorBinding(actorId);
}
function pendingSnapshot(value: unknown): PendingRegistrationPolicy {
  const fields = captureJsonRecord(value, ["cityId", "relation", "change"]);
  if (!fields) throw new Error("Invalid pending registration policy");
  const { cityId, relation } = fields;
  if (!isPublicId(cityId) ||
    !isStoreRelation(relation)) throw new Error("Invalid pending registration policy");
  try {
    return Object.freeze({ cityId, relation, change: prepareOperatorStoreRegistrationChange(fields.change) });
  } catch { throw new Error("Invalid pending registration policy"); }
}
export function registrationPolicyRecovery(actorId: string) {
  return createPendingCommandRecovery(recoveryKey(actorId), pendingSnapshot);
}
