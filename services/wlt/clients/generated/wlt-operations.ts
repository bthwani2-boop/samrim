// GENERATED - do not edit. Run: node tools/dev/generate-openapi-operations.mjs
// Owner contract is services/wlt/contracts/openapi/wlt.openapi.yaml.
// Normalized OpenAPI SHA-256: b6e783bb5c601223c360f1d042f3d2455e4bb01327e73ec3fddb1d605bd2c27d
// DTO and runtime validation remain the owner's responsibility.
export const wltOperations = {
  getCurrentCaptainCodCoverage: { method: "GET", path: "/v1/captains/me/cod-coverage" },
  getCurrentCaptainCodHold: { method: "GET", path: "/v1/captains/me/cod-holds/{assignmentID}" },
  getCurrentCaptainPersonalFundingBalance: { method: "GET", path: "/v1/captains/me/personal-funding" },
  getCurrentCaptainSettlementDestination: { method: "GET", path: "/v1/captains/me/settlement-destination" },
  getCurrentCustomerOrderPaymentAllocation: { method: "GET", path: "/v1/wallets/me/order-payment-allocations/{checkoutID}" },
  getCurrentCustomerWalletBalance: { method: "GET", path: "/v1/wallets/me" },
  getOperatorBeneficiaryDestination: { method: "GET", path: "/v1/operators/beneficiaries/{beneficiaryRole}/{actorId}/destination" },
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
  recordOperatorBeneficiaryDestination: { method: "POST", path: "/v1/operators/beneficiaries/{beneficiaryRole}/{actorId}/destination" },
  recordOperatorStoreCommissionRemittance: { method: "POST", path: "/v1/operators/stores/{storeID}/commission-receivables/remittances" },
} as const;

export const wltBrowserGrantRoles = {
  getCurrentCaptainCodCoverage: ["captain"],
  getCurrentCaptainCodHold: ["captain"],
  getCurrentCaptainPersonalFundingBalance: ["captain"],
  getCurrentCaptainSettlementDestination: ["captain"],
  getCurrentCustomerOrderPaymentAllocation: ["customer"],
  getCurrentCustomerWalletBalance: ["customer"],
  getOperatorBeneficiaryDestination: ["operator"],
  getOperatorCommercialAgreementReview: ["operator"],
  getOperatorStoreCommissionReceivables: ["operator"],
  getOwnedMerchantCommercialAgreementReview: ["merchant"],
  getOwnedMerchantStoreCommissionReceivables: ["merchant"],
  listCurrentCaptainPersonalFundingTransactions: ["captain"],
  listCurrentCustomerWalletTransactions: ["customer"],
  recordIsolatedFinanceAgreementDecision: ["operator"],
  recordIsolatedFinanceAgreementProposal: ["operator"],
  recordIsolatedMerchantAgreementDecision: ["merchant"],
  recordOperatorBeneficiaryDestination: ["operator"],
  recordOperatorStoreCommissionRemittance: ["operator"],
} as const;
