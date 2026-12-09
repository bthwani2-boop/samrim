import { Component, lazy, type ReactNode, Suspense, useEffect } from "react";
import { Route, Routes } from "react-router";
import { readIsolatedOperatorEntryConfig } from "../src/features/access/operator-entry-screen";
import { operatorRoutes } from "../src/features/navigation/operator-routes";
import { useOperatorSession } from "../src/features/session/operator-session-context";
import OperatorRoot from "../src/providers/operator-root";
import OperatorWorkspaceLayout from "./(workspace)/layout";
import NotFound from "./not-found";
import OperatorEntryPage from "./page";

const OperatorPermissionPage = lazy(() => import("./(workspace)/access/operators/[operatorId]/page"));
const AccessPage = lazy(() => import("./(workspace)/access/page"));
const CaptainDetailPage = lazy(() => import("./(workspace)/captains/[actorId]/page"));
const CaptainsPage = lazy(() => import("./(workspace)/captains/page"));
const CaptainRegistrationsPage = lazy(() => import("./(workspace)/captains/registrations/page"));
const CatalogCategoriesPage = lazy(() => import("./(workspace)/catalog/categories/page"));
const CatalogPage = lazy(() => import("./(workspace)/catalog/page"));
const CatalogProductsPage = lazy(() => import("./(workspace)/catalog/products/page"));
const CatalogSharedProductsPage = lazy(() => import("./(workspace)/catalog/shared-products/page"));
const FinanceBeneficiaryDestinationsPage = lazy(() => import("./(workspace)/finance/beneficiary-destinations/page"));
const FinanceWithdrawalsAndRefundsPage = lazy(() => import("./(workspace)/finance/withdrawals-and-refunds/page"));
const FinanceMerchantReceivablesPage = lazy(() => import("./(workspace)/finance/merchant-commission-receivables/page"));
const FinanceMerchantCommissionsPage = lazy(() => import("./(workspace)/finance/merchant-store-commissions/page"));
const FinancePage = lazy(() => import("./(workspace)/finance/page"));
const HrEmployeeDetailPage = lazy(() => import("./(workspace)/hr/employees/[employeeId]/page"));
const HrEmployeesPage = lazy(() => import("./(workspace)/hr/employees/page"));
const HrPage = lazy(() => import("./(workspace)/hr/page"));
const MarketingPage = lazy(() => import("./(workspace)/marketing/page"));
const MerchantsJoiningPage = lazy(() => import("./(workspace)/merchants/joining/page"));
const MerchantsPage = lazy(() => import("./(workspace)/merchants/page"));
const MerchantsPublicStoreDetailPage = lazy(() => import("./(workspace)/merchants/public-stores/[storeId]/page"));
const MerchantsPublicStoresPage = lazy(() => import("./(workspace)/merchants/public-stores/page"));
const MerchantsStoreDetailPage = lazy(() => import("./(workspace)/merchants/stores/[storeId]/page"));
const OperationsOrderPage = lazy(() => import("./(workspace)/operations/[orderId]/page"));
const OperationsPage = lazy(() => import("./(workspace)/operations/page"));
const OperationsStageTargetsPage = lazy(() => import("./(workspace)/operations/stage-targets/page"));
const OperationsStoreAvailabilityPage = lazy(() => import("./(workspace)/operations/store-availability/page"));
const PoliciesPage = lazy(() => import("./(workspace)/policies/page"));
const PoliciesStageTargetsPage = lazy(() => import("./(workspace)/policies/stage-targets/page"));
const PoliciesStoreRegistrationPage = lazy(() => import("./(workspace)/policies/store-registration/page"));
const WorkspaceHomePage = lazy(() => import("./(workspace)/workspace/page"));

// Preserve issued legacy finance links only after a fresh Identity finance projection.
function LegacyFinanceRedirect({ to }: { to: string }) {
  const state = useOperatorSession();
  const admitted = state.status === "verified" && state.access.grants.includes("finance");
  useEffect(() => {
    if (admitted) window.location.replace(to);
  }, [admitted, to]);
  return null;
}

class OperatorErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (this.state.failed) {
      return (
        <main style={{ padding: "2rem" }}>
          <h1>تعذّر عرض هذه الصفحة</h1>
          <p>حدث خطأ غير متوقع أثناء عرض لوحة المشغّل.</p>
          <a href="/">العودة إلى لوحة المشغّل</a>
        </main>
      );
    }
    return this.props.children;
  }
}

export default function OperatorAppRouter() {
  const isolated = readIsolatedOperatorEntryConfig();
  const enabled =
    isolated !== null &&
    typeof window !== "undefined" &&
    window.location.host === new URL(isolated.browserOrigin).host;

  return (
    <OperatorErrorBoundary>
      <OperatorRoot enabled={enabled}>
        <Suspense
          fallback={
            <main style={{ padding: "2rem" }} aria-busy="true">
              <p>جاري تحميل الصفحة…</p>
            </main>
          }
        >
          <Routes>
            <Route caseSensitive path={operatorRoutes.entry} element={<OperatorEntryPage />} />
            <Route element={<OperatorWorkspaceLayout />}>
              <Route caseSensitive path={operatorRoutes.workspace} element={<WorkspaceHomePage />} />
              <Route caseSensitive path={operatorRoutes.access} element={<AccessPage />} />
              <Route caseSensitive path={operatorRoutes.accessOperator} element={<OperatorPermissionPage />} />
              <Route caseSensitive path={operatorRoutes.captains} element={<CaptainsPage />} />
              <Route caseSensitive path={operatorRoutes.captainsRegistrations} element={<CaptainRegistrationsPage />} />
              <Route caseSensitive path={operatorRoutes.captainDetail} element={<CaptainDetailPage />} />
              <Route caseSensitive path={operatorRoutes.catalog} element={<CatalogPage />} />
              <Route caseSensitive path={operatorRoutes.catalogCategories} element={<CatalogCategoriesPage />} />
              <Route caseSensitive path={operatorRoutes.catalogProducts} element={<CatalogProductsPage />} />
              <Route caseSensitive path={operatorRoutes.catalogSharedProducts} element={<CatalogSharedProductsPage />} />
              <Route caseSensitive path={operatorRoutes.finance} element={<FinancePage />} />
              <Route caseSensitive path={operatorRoutes.financeMerchantStoreCommissions} element={<FinanceMerchantCommissionsPage />} />
              <Route caseSensitive path={operatorRoutes.financeMerchantCommissionReceivables} element={<FinanceMerchantReceivablesPage />} />
              <Route caseSensitive path={operatorRoutes.financeBeneficiaryDestinations} element={<FinanceBeneficiaryDestinationsPage />} />
              <Route caseSensitive path={operatorRoutes.financeWithdrawalsAndRefunds} element={<FinanceWithdrawalsAndRefundsPage />} />
              <Route
                caseSensitive
                path={operatorRoutes.financeLegacyPartnerStoreCommissions}
                element={<LegacyFinanceRedirect to={operatorRoutes.financeMerchantStoreCommissions} />}
              />
              <Route
                caseSensitive
                path={operatorRoutes.financeLegacyPartnerCommissionReceivables}
                element={<LegacyFinanceRedirect to={operatorRoutes.financeMerchantCommissionReceivables} />}
              />
              <Route caseSensitive path={operatorRoutes.hr} element={<HrPage />} />
              <Route caseSensitive path={operatorRoutes.hrEmployees} element={<HrEmployeesPage />} />
              <Route caseSensitive path={operatorRoutes.hrEmployeeDetail} element={<HrEmployeeDetailPage />} />
              <Route caseSensitive path={operatorRoutes.marketing} element={<MarketingPage />} />
              <Route caseSensitive path={operatorRoutes.merchants} element={<MerchantsPage />} />
              <Route caseSensitive path={operatorRoutes.merchantsJoining} element={<MerchantsJoiningPage />} />
              <Route caseSensitive path={operatorRoutes.merchantsPublicStores} element={<MerchantsPublicStoresPage />} />
              <Route caseSensitive path={operatorRoutes.merchantsPublicStoreDetail} element={<MerchantsPublicStoreDetailPage />} />
              <Route caseSensitive path={operatorRoutes.merchantsStoreDetail} element={<MerchantsStoreDetailPage />} />
              <Route caseSensitive path={operatorRoutes.operations} element={<OperationsPage />} />
              <Route caseSensitive path={operatorRoutes.operationsStageTargets} element={<OperationsStageTargetsPage />} />
              <Route caseSensitive path={operatorRoutes.operationsStoreAvailability} element={<OperationsStoreAvailabilityPage />} />
              <Route caseSensitive path={operatorRoutes.operationsOrderDetail} element={<OperationsOrderPage />} />
              <Route caseSensitive path={operatorRoutes.policies} element={<PoliciesPage />} />
              <Route caseSensitive path={operatorRoutes.policiesStageTargets} element={<PoliciesStageTargetsPage />} />
              <Route caseSensitive path={operatorRoutes.policiesStoreRegistration} element={<PoliciesStoreRegistrationPage />} />
            </Route>
            <Route path="*" element={<NotFound />} />
          </Routes>
        </Suspense>
      </OperatorRoot>
    </OperatorErrorBoundary>
  );
}
