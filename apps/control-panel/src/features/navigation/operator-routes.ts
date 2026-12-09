import { matchPath } from "react-router";

// Single canonical route owner for Operator. Both the Vite host admission policy
// and the React Router tree consume these exact definitions with case-sensitive
// matching so host-level 404 boundaries and client-side routing never drift.
export const operatorRoutes = {
  entry: "/",
  workspace: "/workspace",
  access: "/access",
  accessOperator: "/access/operators/:operatorId",
  captains: "/captains",
  captainsRegistrations: "/captains/registrations",
  captainDetail: "/captains/:actorId",
  catalog: "/catalog",
  catalogCategories: "/catalog/categories",
  catalogProducts: "/catalog/products",
  catalogSharedProducts: "/catalog/shared-products",
  finance: "/finance",
  financeMerchantStoreCommissions: "/finance/merchant-store-commissions",
  financeMerchantCommissionReceivables: "/finance/merchant-commission-receivables",
  financeBeneficiaryDestinations: "/finance/beneficiary-destinations",
  financeWithdrawalsAndRefunds: "/finance/withdrawals-and-refunds",
  financeLegacyPartnerStoreCommissions: "/finance/partner-store-commissions",
  financeLegacyPartnerCommissionReceivables: "/finance/partner-commission-receivables",
  hr: "/hr",
  hrEmployees: "/hr/employees",
  hrEmployeeDetail: "/hr/employees/:employeeId",
  marketing: "/marketing",
  merchants: "/merchants",
  merchantsJoining: "/merchants/joining",
  merchantsPublicStores: "/merchants/public-stores",
  merchantsPublicStoreDetail: "/merchants/public-stores/:storeId",
  merchantsStoreDetail: "/merchants/stores/:storeId",
  operations: "/operations",
  operationsStageTargets: "/operations/stage-targets",
  operationsStoreAvailability: "/operations/store-availability",
  operationsOrderDetail: "/operations/:orderId",
  policies: "/policies",
  policiesStageTargets: "/policies/stage-targets",
  policiesStoreRegistration: "/policies/store-registration",
} as const;

export const operatorRoutePatterns: readonly string[] = Object.freeze(Object.values(operatorRoutes));

export function matchesOperatorRoute(pathname: string): boolean {
  return operatorRoutePatterns.some((pattern) =>
    matchPath({ path: pattern, end: true, caseSensitive: true }, pathname) !== null,
  );
}
