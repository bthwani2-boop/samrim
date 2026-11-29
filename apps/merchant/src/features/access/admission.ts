import {
  admitCurrentCustomerAsMerchant, IdentityClientError, readVerifiedIdentitySession,
  resumeCurrentCustomerMerchantSession, revokeVerifiedIdentitySession, verifyCustomerPhoneChallenge,
} from "@bthwani/identity";

// Only a definite owner denial proves that the credential is no longer usable.
export function revoked(error: unknown): boolean {
  return error instanceof IdentityClientError && error.status === 401 && error.code === "UNAUTHORIZED";
}
export async function confirmRevocation(action: () => Promise<void>): Promise<void> {
  try { await action(); } catch (error) { if (!revoked(error)) throw error; }
}
export async function revokeUndeliveredAdmissionSession(origin: string, bearer: string): Promise<void> {
  await confirmRevocation(() => revokeVerifiedIdentitySession(origin, bearer, AbortSignal.timeout(2000)));
}

/** Exchange the verified Customer's proof for exactly that actor's Merchant role.
 * The temporary Customer credential never belongs in Merchant storage.
 * Only definitive ALREADY_PROVISIONED admits the distinct reentry command.
 */
export async function verifyMerchantAdmission(origin: string, ticket: string, code: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const customer = await verifyCustomerPhoneChallenge(origin, ticket, code, signal);
  let merchant: string | undefined;
  let customerRevocationStarted = false;
  try {
    const source = await readVerifiedIdentitySession(origin, customer.accessToken, signal);
    if (source.role !== "customer") throw new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
    const issued = await admitCurrentCustomerAsMerchant(origin, customer.accessToken, signal).catch(error => {
      if (signal.aborted || !(error instanceof IdentityClientError) ||
          error.status !== 409 || error.code !== "ALREADY_PROVISIONED") throw error;
      return resumeCurrentCustomerMerchantSession(origin, customer.accessToken, signal);
    });
    merchant = issued.accessToken;
    const session = await readVerifiedIdentitySession(origin, merchant, signal);
    if (session.role !== "merchant" || session.actorId !== source.actorId) {
      throw new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
    }
    signal.throwIfAborted();
    customerRevocationStarted = true;
    await revokeUndeliveredAdmissionSession(origin, customer.accessToken);
    signal.throwIfAborted();
    return { bearer: merchant, session };
  } catch (error) {
    if (merchant !== undefined) await revokeUndeliveredAdmissionSession(origin, merchant).catch(() => undefined);
    if (!customerRevocationStarted) await revokeUndeliveredAdmissionSession(origin, customer.accessToken).catch(() => undefined);
    throw error;
  }
}
