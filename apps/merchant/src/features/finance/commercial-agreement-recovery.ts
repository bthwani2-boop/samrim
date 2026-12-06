import { isPublicId } from "@bthwani/dsh";
import { isIdentityActorId } from "@bthwani/identity";
import { type AgreementDecisionInput, isAgreementRecoveryFingerprint, prepareMerchantAgreementDecision, prepareMerchantAgreementDecisionDraft, resolveAgreementRecovery, WltDecisionError } from "@bthwani/wlt";

export type MerchantDecision = AgreementDecisionInput<"ACCEPTED" | "DECLINED">;
export type DecisionDraft = Omit<MerchantDecision, "operationId">;

type RecoveryPort = Readonly<{
  read: (key: string) => Promise<string | null>;
  write: (key: string, value: string) => Promise<void>;
  lock: <T>(key: string, action: () => Promise<T>) => Promise<T>;
  digest: (value: string) => Promise<string>;
  randomUUID: () => string;
}>;

export async function submitAgreementDecision(port: RecoveryPort, actorId: string, storeId: string, draft: DecisionDraft,
  admitted: () => boolean, send: (command: MerchantDecision) => Promise<void>) {
  if (!isIdentityActorId(actorId) || !isPublicId(storeId) || !admitted()) throw new WltDecisionError("NOT_SENT", 403);
  // All async work uses this detached canonical snapshot, never the mutable
  // caller draft. Keep the persisted key/fingerprint format compatible.
  const terms = prepareMerchantAgreementDecisionDraft(draft);
  const scope = JSON.stringify([actorId, storeId, terms.version, terms.proposalOperationId]);
  const fingerprint = await port.digest(JSON.stringify([terms.decision, terms.reason]));
  const scopeDigest = await port.digest(scope);
  if (!isAgreementRecoveryFingerprint(fingerprint) || !isAgreementRecoveryFingerprint(scopeDigest)) {
    throw new WltDecisionError("NOT_SENT", 503);
  }
  const key = `bthwani.merchant.agreement-decision.v1.${scopeDigest}`;
  await port.lock(key, async () => {
    if (!admitted()) throw new WltDecisionError("NOT_SENT", 403);
    const recovery = resolveAgreementRecovery(await port.read(key), [fingerprint], () => port.randomUUID());
    if (!recovery) throw new WltDecisionError("UNCONFIRMED", 409);
    const command = prepareMerchantAgreementDecision({ ...terms, operationId: recovery.operationId });
    if (!admitted()) throw new WltDecisionError("NOT_SENT", 403);
    if (recovery.record !== null) await port.write(key, recovery.record);
    if (!admitted()) throw new WltDecisionError("NOT_SENT", 403);
    await send(command);
  });
}
