import { identityOperations } from "./generated/identity-operations.ts";
import type { IssuedRoleSession } from "./identity-evidence.ts";
import { identitySessionClock, issuedSessionFrom, sessionExpiryMilliseconds, sessionFrom } from "./identity-evidence.ts";
import { IdentityClientError } from "./owner-response.ts";
import { verifyCustomerPhoneChallenge } from "./phone-challenge.ts";
import { confirmIdentityRevocation, readVerifiedIdentitySession, revokeVerifiedIdentitySession } from "./sessions.ts";
import { ownerRequest } from "./transport.ts";

/** Requires a verified Customer session. Never implies a DSH Store grant. */
export async function admitCurrentCustomerAsMerchant(
  baseUrl: string, customerBearer: string, signal?: AbortSignal,
): Promise<IssuedRoleSession> {
  return issuedSessionFrom(await ownerRequest(baseUrl, identityOperations.admitVerifiedCurrentCustomerAsMerchant.path,
    customerBearer, "POST", 201, signal));
}
/** Opens an independent session for the same active Merchant role. */
export async function resumeCurrentCustomerMerchantSession(
  baseUrl: string, customerBearer: string, signal?: AbortSignal,
): Promise<IssuedRoleSession> {
  return issuedSessionFrom(await ownerRequest(baseUrl, identityOperations.resumeVerifiedCurrentCustomerMerchantSession.path,
    customerBearer, "POST", 200, signal));
}
/** The DSH-approved Captain standing is checked again by Identity at issue time. */
export async function admitCurrentCustomerAsCaptain(
  baseUrl: string, customerBearer: string, signal?: AbortSignal,
): Promise<IssuedRoleSession> {
  return issuedSessionFrom(await ownerRequest(baseUrl, identityOperations.admitVerifiedCustomerAsApprovedCaptain.path,
    customerBearer, "POST", 201, signal));
}
/** Re-entry rotates the existing Captain bearer without reactivating a role. */
export async function resumeCurrentCustomerCaptainSession(
  baseUrl: string, customerBearer: string, signal?: AbortSignal,
): Promise<IssuedRoleSession> {
  return issuedSessionFrom(await ownerRequest(baseUrl, identityOperations.resumeApprovedCaptainRoleSession.path,
    customerBearer, "POST", 200, signal));
}

/** Verify the phone proof and exchange only its current Customer actor for
 * the corresponding Merchant session. This does not grant DSH Store access.
 * The temporary Customer credential is retired before the receipt is delivered.
 */
export async function verifyMerchantAdmission(origin: string, ticket: string, code: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const customer = await verifyCustomerPhoneChallenge(origin, ticket, code, signal);
  let merchant: string | undefined;
  let customerRevocationStarted = false;
  const retire = (bearer: string) => confirmIdentityRevocation(() =>
    revokeVerifiedIdentitySession(origin, bearer, AbortSignal.timeout(2000)));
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
    const issuedExpiry = sessionExpiryMilliseconds(issued.sessionExpiresAt);
    const verifiedExpiry = sessionExpiryMilliseconds(session.sessionExpiresAt);
    if (issuedExpiry === null || verifiedExpiry === null) throw new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
    signal.throwIfAborted();
    customerRevocationStarted = true;
    await retire(customer.accessToken);
    signal.throwIfAborted();
    const now = identitySessionClock(session);
    if (Math.min(issuedExpiry, verifiedExpiry) <= now()) throw new IdentityClientError(502, "OWNER_RESPONSE_INVALID");
    return { bearer: merchant, session: sessionFrom({ ...session,
      sessionExpiresAt: issuedExpiry < verifiedExpiry ? issued.sessionExpiresAt : session.sessionExpiresAt }, now) };
  } catch (error) {
    if (merchant !== undefined) await retire(merchant).catch(() => undefined);
    if (!customerRevocationStarted) await retire(customer.accessToken).catch(() => undefined);
    throw error;
  }
}
