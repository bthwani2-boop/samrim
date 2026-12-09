/** Public contract-derived Identity client API; implementations remain owner-local. */

export { type BrowserIdentitySession, type BrowserOperatorWorkspaceAccess, type BrowserSessionState, createBrowserIdentitySession, parseBrowserIdentitySession } from "./browser-sessions.ts";
export { identityOperations } from "./generated/identity-operations.ts";
export type { IdentityRole, IssuedRoleSession, VerifiedIdentitySession } from "./identity-evidence.ts";
export { constrainIdentitySessionLifetime, createIdentityExpiryClock, identitySessionClock, isIdentityActorId, isIdentityCredential, isIdentityOwnerGrant, isOperatorActorId, issuedSessionFrom as parseIssuedIdentitySession, sessionExpiryMilliseconds as identitySessionExpiryMilliseconds, sessionFrom as parseVerifiedIdentitySession } from "./identity-evidence.ts";
export { bindIsolatedIdentityStorage, encodeIsolatedIdentityCookieCredential, isolatedIdentityBrowserOrigins, isolatedIdentityCredentialKey, isolatedIdentityStorageOrigin, parseIdentityActorExpectation, parseIsolatedIdentityCookieCredential } from "./isolated-session-storage.ts";
export { createNativeCredentialStorage, formatNativeIdentityBinding, type NativeCredentialSnapshot, type NativeIdentityStore, sameNativeCredentialSnapshot } from "./native-credential-storage.ts";
export { createNativeIdentityQueue, createNativeIdentitySession, nativeSessionPresentation, parseNativeIdentityBinding } from "./native-session.ts";
export { parseInitialOperatorOptions, parsePasskeyOptions, validAssertion, validInitialOperatorPayload } from "./operator-passkeys.ts";
export { canChangeOperatorPermissionRevision, canonicalOperatorPermissionCommand, type IdentityOperatorPermission, identityOperatorPermissions, normalizeOperatorPermissionReason, type OperatorPermissionChange, type OperatorPermissionRevision } from "./operator-permission-evidence.ts";
export { changeOriginalOperatorPermission, readEffectiveOperatorPermission, reviewOriginalOperatorPermissions } from "./operator-permissions.ts";
export { identityDevelopmentBrowserOrigin, isolatedNativeOwnerOrigin, operatorOperationScopesPresent, resolveIdentityBrowserOrigin } from "./owner-endpoint.ts";
export { IdentityClientError } from "./owner-response.ts";
export type { PersistedIdentityCredentials, PersistentIdentityGrant, RotatedIdentitySession } from "./persistent-sessions.ts";
export { establishPersistentIdentitySession, readPersistentIdentityRole, requireLivePersistentGrant, revokePersistentIdentitySession, rotatePersistentIdentitySession } from "./persistent-sessions.ts";
export { isIdentityPhoneCode, issueCustomerPhoneChallenge, normalizeYemeniMobile, parseCustomerPhoneChallenge, verifyCustomerPhoneChallenge } from "./phone-challenge.ts";
export { admitCurrentCustomerAsCaptain, admitCurrentCustomerAsMerchant, resumeCurrentCustomerCaptainSession, resumeCurrentCustomerMerchantSession, verifyMerchantAdmission } from "./role-admission.ts";
export { confirmIdentityRevocation, createNativeIdentitySettlement, isIdentityPermissionDenied, isIdentitySessionContextChanged, isIdentitySessionContextLost, isIdentitySessionDenied, readVerifiedIdentitySession, revokeVerifiedIdentitySession } from "./sessions.ts";
