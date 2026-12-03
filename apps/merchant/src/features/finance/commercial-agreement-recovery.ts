import { isPublicId } from "@bthwani/dsh";
import { isIdentityActorId } from "@bthwani/identity";
import { type AgreementDecisionInput, prepareMerchantAgreementDecision, prepareMerchantAgreementDecisionDraft, WltDecisionError } from "@bthwani/wlt";

export type MerchantDecision = AgreementDecisionInput<"ACCEPTED" | "DECLINED">;
export type DecisionDraft = Omit<MerchantDecision, "operationId">;

type RecoveryPort = Readonly<{
  read: (key: string) => Promise<string | null>;
  write: (key: string, value: string) => Promise<void>;
  lock: <T>(key: string, run: () => Promise<T>) => Promise<T>;
  digest: (value: string) => Promise<string>;
  operationId: () => string;
}>;

export async function submitAgreementDecision(port: RecoveryPort, actorId: string, storeId: string, draft: DecisionDraft,
  admitted: () => boolean, send: (command: MerchantDecision) => Promise<void>) {
  if (!isIdentityActorId(actorId) || !isPublicId(storeId) || !admitted()) throw new WltDecisionError("NOT_SENT", 403);
  // All async work uses this detached canonical snapshot, never the mutable
  // caller draft. Keep the persisted key/fingerprint format compatible.
  const terms = prepareMerchantAgreementDecisionDraft(draft);
  const scope = JSON.stringify([actorId, storeId, terms.version, terms.proposalOperationId]);
  const fingerprint = await port.digest(JSON.stringify([terms.decision, terms.reason]));
  const key = "bthwani.merchant.agreement-decision.v1." + await port.digest(scope);
  await port.lock(key, async () => {
    if (!admitted()) throw new WltDecisionError("NOT_SENT", 403);
    const saved = await port.read(key);
    const pending = saved?.match(/^([a-f0-9]{64}):([a-f0-9-]{36})$/u);
    if (saved !== null && (!pending || pending[1] !== fingerprint)) throw new WltDecisionError("UNCONFIRMED", 409);
    const command = prepareMerchantAgreementDecision({ ...terms, operationId: pending?.[2] ?? port.operationId() });
    if (!admitted()) throw new WltDecisionError("NOT_SENT", 403);
    if (saved === null) await port.write(key, `${fingerprint}:${command.operationId}`);
    if (!admitted()) throw new WltDecisionError("NOT_SENT", 403);
    await send(command);
  });
}
