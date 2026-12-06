/** Public contract-derived Identity client API; implementations remain owner-local. */

export { type BrowserIdentitySession, type BrowserOperatorWorkspaceAccess, type BrowserSessionState, createBrowserIdentitySession, parseBrowserIdentitySession } from "./browser-sessions.ts";
export { identityOperations } from "./generated/identity-operations.ts";
export { createIdentityExpiryClock, isIdentityActorId, isIdentityCredential, isIdentityOwnerGrant, isOperatorActorId, issuedSessionFrom as parseIssuedIdentitySession, sessionExpiryMilliseconds as identitySessionExpiryMilliseconds, sessionFrom as parseVerifiedIdentitySession } from "./identity-evidence.ts";
export { bindIsolatedIdentityStorage, encodeIsolatedIdentityCookieCredential, isolatedIdentityBrowserOrigins, isolatedIdentityCredentialKey, isolatedIdentityStorageOrigin, parseIdentityActorExpectation, parseIsolatedIdentityCookieCredential } from "./isolated-session-storage.ts";
export { createNativeCredentialStorage, type NativeCredentialSnapshot, type NativeIdentityStore, sameNativeCredentialSnapshot } from "./native-credential-storage.ts";
export { createNativeIdentitySession, createNativeIdentitySettlement, parseNativeIdentityBinding } from "./native-session.ts";
export { parseInitialOperatorOptions, parsePasskeyOptions, validAssertion, validInitialOperatorPayload } from "./operator-passkeys.ts";
export { canChangeOperatorPermissionRevision, canonicalOperatorPermissionCommand, changeOriginalOperatorPermission, normalizeOperatorPermissionReason, readEffectiveOperatorPermission, reviewOriginalOperatorPermissions } from "./operator-permissions.ts";
export { identityDevelopmentBrowserOrigin } from "./owner-endpoint.ts";
export { IdentityClientError } from "./owner-response.ts";
export { establishPersistentIdentitySession, readPersistentIdentityRole, revokePersistentIdentitySession, rotatePersistentIdentitySession } from "./persistent-sessions.ts";
export { isIdentityPhoneCode, issueCustomerPhoneChallenge, normalizeYemeniMobile, parseCustomerPhoneChallenge, verifyCustomerPhoneChallenge } from "./phone-challenge.ts";
export { admitCurrentCustomerAsCaptain, admitCurrentCustomerAsMerchant, resumeCurrentCustomerCaptainSession, resumeCurrentCustomerMerchantSession, verifyMerchantAdmission } from "./role-admission.ts";
export { confirmIdentityRevocation, isIdentityPermissionDenied, isIdentitySessionContextChanged, isIdentitySessionContextLost, isIdentitySessionDenied, readVerifiedIdentitySession, revokeVerifiedIdentitySession } from "./sessions.ts";
export type {
  IdentityOperatorPermission,
  IdentityRole,
  IssuedRoleSession,
  OperatorPermissionChange,
  OperatorPermissionRevision,
  PersistedIdentityCredentials,
  PersistentIdentityGrant,
  RotatedIdentitySession,
  VerifiedIdentitySession,
} from "./types.ts";
export { identityOperatorPermissions } from "./types.ts";
