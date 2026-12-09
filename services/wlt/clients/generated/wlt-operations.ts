// GENERATED - do not edit. Run: node tools/dev/generate-openapi-operations.mjs
// Owner contract is services/wlt/contracts/openapi/wlt.openapi.yaml.
// Normalized OpenAPI SHA-256: 628f32e4dc74b3b4ce07c7f2afbe298b9a5787a9e54ea1a95665bc93983c60ee
// DTO and runtime validation remain the owner's responsibility.
export const wltOperations = {
  getCurrentCaptainCodCoverage: { method: "GET", path: "/v1/captains/me/cod-coverage" },
  getCurrentCaptainCodHold: { method: "GET", path: "/v1/captains/me/cod-holds/{assignmentID}" },
  getCurrentCaptainPersonalFundingBalance: { method: "GET", path: "/v1/captains/me/personal-funding" },
  getCurrentCustomerOrderPaymentAllocation: { method: "GET", path: "/v1/wallets/me/order-payment-allocations/{checkoutID}" },
  getCurrentCustomerWalletBalance: { method: "GET", path: "/v1/wallets/me" },
  getOperatorCommercialAgreementReview: { method: "GET", path: "/v1/operators/stores/{storeID}/commercial-agreement" },
  getOperatorStoreCommissionReceivables: { method: "GET", path: "/v1/operators/stores/{storeID}/commission-receivables" },
  getOwnedMerchantCommercialAgreementReview: { method: "GET", path: "/v1/merchants/stores/{storeID}/commercial-agreement" },
  getOwnedMerchantStoreCommissionReceivables: { method: "GET", path: "/v1/merchants/stores/{storeID}/commission-receivables" },
  getWltDevelopmentHealth: { method: "GET", path: "/health" },
  listCurrentCaptainPersonalFundingTransactions: { method: "GET", path: "/v1/captains/me/personal-funding/transactions" },
  listCurrentCustomerWalletTransactions: { method: "GET", path: "/v1/wallets/me/transactions" },
  recordIsolatedFinanceAgreementDecision: { method: "POST", path: "/v1/operators/stores/{storeID}/commercial-agreement/decisions" },
  recordIsolatedFinanceAgreementProposal: { method: "POST", path: "/v1/operators/stores/{storeID}/commercial-agreement/proposals" },
  recordIsolatedMerchantAgreementDecision: { method: "POST", path: "/v1/merchants/stores/{storeID}/commercial-agreement/decisions" },
  recordOperatorStoreCommissionRemittance: { method: "POST", path: "/v1/operators/stores/{storeID}/commission-receivables/remittances" },
} as const;

export const wltBrowserGrantRoles = {
  getCurrentCaptainCodCoverage: ["captain"],
  getCurrentCaptainCodHold: ["captain"],
  getCurrentCaptainPersonalFundingBalance: ["captain"],
  getCurrentCustomerOrderPaymentAllocation: ["customer"],
  getCurrentCustomerWalletBalance: ["customer"],
  getOperatorCommercialAgreementReview: ["operator"],
  getOperatorStoreCommissionReceivables: ["operator"],
  getOwnedMerchantCommercialAgreementReview: ["merchant"],
  getOwnedMerchantStoreCommissionReceivables: ["merchant"],
  listCurrentCaptainPersonalFundingTransactions: ["captain"],
  listCurrentCustomerWalletTransactions: ["customer"],
  recordIsolatedFinanceAgreementDecision: ["operator"],
  recordIsolatedFinanceAgreementProposal: ["operator"],
  recordIsolatedMerchantAgreementDecision: ["merchant"],
  recordOperatorStoreCommissionRemittance: ["operator"],
} as const;
