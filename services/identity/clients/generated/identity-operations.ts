// GENERATED - do not edit. Run: node tools/dev/generate-openapi-operations.mjs
// Owner contract is services/identity/contracts/openapi/identity.openapi.yaml.
// Normalized OpenAPI SHA-256: 3b867e6cf53ca9888eecc1c24b2f8cbec595cf5538514112a8d4a2f54eb9f3f1
// DTO and runtime validation remain the owner's responsibility.
export const identityOperations = {
  admitVerifiedCurrentCustomerAsMerchant: { method: "POST", path: "/v1/actors/me/merchant-role" },
  admitVerifiedCustomerAsApprovedCaptain: { method: "POST", path: "/v1/actors/me/captain-role" },
  beginExistingOperatorPasskeyRecovery: { method: "POST", path: "/v1/operators/passkey/recovery/options" },
  beginInitialOperatorPasskeyRegistration: { method: "POST", path: "/v1/operators/passkey/bootstrap/options" },
  beginOperatorPasskeyAuthentication: { method: "POST", path: "/v1/operators/passkey/authentication/options" },
  establishPersistentIdentitySession: { method: "POST", path: "/v1/sessions/persistent" },
  finishExistingOperatorPasskeyRecovery: { method: "POST", path: "/v1/operators/passkey/recovery" },
  finishInitialOperatorPasskeyRegistration: { method: "POST", path: "/v1/operators/passkey/bootstrap" },
  finishOperatorPasskeyAuthentication: { method: "POST", path: "/v1/operators/passkey/authentication" },
  getBrowserSession: { method: "GET", path: "/v1/browser/sessions/current" },
  getEffectiveOperatorPermission: { method: "GET", path: "/v1/operators/me/permissions/{permission}" },
  getIdentityDevelopmentHealth: { method: "GET", path: "/health" },
  getVerifiedIdentitySession: { method: "GET", path: "/v1/sessions/current" },
  issueBrowserCustomerCartGrant: { method: "POST", path: "/v1/browser/sessions/customer-cart-grant" },
  issueCustomerPhoneChallenge: { method: "POST", path: "/v1/customer-auth/phone-challenges" },
  manageOriginalOperatorPermission: { method: "PATCH", path: "/v1/operators/{actorId}/permissions/{permission}" },
  renewBrowserSession: { method: "POST", path: "/v1/browser/sessions/refresh" },
  resolveBrowserCustomerCartGrant: { method: "GET", path: "/v1/internal/browser/customer-cart-session" },
  resumeApprovedCaptainRoleSession: { method: "POST", path: "/v1/actors/me/captain-session" },
  resumeVerifiedCurrentCustomerMerchantSession: { method: "POST", path: "/v1/actors/me/merchant-session" },
  reviewOriginalOperatorPermissions: { method: "GET", path: "/v1/operators/{actorId}/permissions" },
  revokeBrowserSession: { method: "DELETE", path: "/v1/browser/sessions/current" },
  revokeCurrentIdentitySession: { method: "DELETE", path: "/v1/sessions/current" },
  revokePersistentIdentitySession: { method: "DELETE", path: "/v1/sessions/refresh" },
  rotatePersistentIdentitySession: { method: "POST", path: "/v1/sessions/refresh" },
  verifyBrowserPhoneSession: { method: "POST", path: "/v1/browser/sessions/phone-verification" },
  verifyCustomerPhoneChallenge: { method: "POST", path: "/v1/customer-auth/phone-verification" },
} as const;
