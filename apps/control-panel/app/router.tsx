import { Component, lazy, type ReactNode, Suspense } from "react";
import { Route, Routes } from "react-router";
import { readIsolatedOperatorEntryConfig } from "../src/features/access/operator-entry-screen";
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
const FinanceMerchantReceivablesPage = lazy(() => import("./(workspace)/finance/merchant-commission-receivables/page"));
const FinanceMerchantCommissionsPage = lazy(() => import("./(workspace)/finance/merchant-store-commissions/page"));
const FinancePage = lazy(() => import("./(workspace)/finance/page"));
const FinancePartnerReceivablesPage = lazy(() => import("./(workspace)/finance/partner-commission-receivables/page"));
const FinancePartnerCommissionsPage = lazy(() => import("./(workspace)/finance/partner-store-commissions/page"));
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
            <Route path="/" element={<OperatorEntryPage />} />
            <Route element={<OperatorWorkspaceLayout />}>
              <Route path="/workspace" element={<WorkspaceHomePage />} />
              <Route path="/access" element={<AccessPage />} />
              <Route path="/access/operators/:operatorId" element={<OperatorPermissionPage />} />
              <Route path="/captains" element={<CaptainsPage />} />
              <Route path="/captains/registrations" element={<CaptainRegistrationsPage />} />
              <Route path="/captains/:actorId" element={<CaptainDetailPage />} />
              <Route path="/catalog" element={<CatalogPage />} />
              <Route path="/catalog/categories" element={<CatalogCategoriesPage />} />
              <Route path="/catalog/products" element={<CatalogProductsPage />} />
              <Route path="/catalog/shared-products" element={<CatalogSharedProductsPage />} />
              <Route path="/finance" element={<FinancePage />} />
              <Route path="/finance/merchant-store-commissions" element={<FinanceMerchantCommissionsPage />} />
              <Route path="/finance/merchant-commission-receivables" element={<FinanceMerchantReceivablesPage />} />
              <Route path="/finance/partner-store-commissions" element={<FinancePartnerCommissionsPage />} />
              <Route path="/finance/partner-commission-receivables" element={<FinancePartnerReceivablesPage />} />
              <Route path="/hr" element={<HrPage />} />
              <Route path="/hr/employees" element={<HrEmployeesPage />} />
              <Route path="/hr/employees/:employeeId" element={<HrEmployeeDetailPage />} />
              <Route path="/marketing" element={<MarketingPage />} />
              <Route path="/merchants" element={<MerchantsPage />} />
              <Route path="/merchants/joining" element={<MerchantsJoiningPage />} />
              <Route path="/merchants/public-stores" element={<MerchantsPublicStoresPage />} />
              <Route path="/merchants/public-stores/:storeId" element={<MerchantsPublicStoreDetailPage />} />
              <Route path="/merchants/stores/:storeId" element={<MerchantsStoreDetailPage />} />
              <Route path="/operations" element={<OperationsPage />} />
              <Route path="/operations/stage-targets" element={<OperationsStageTargetsPage />} />
              <Route path="/operations/store-availability" element={<OperationsStoreAvailabilityPage />} />
              <Route path="/operations/:orderId" element={<OperationsOrderPage />} />
              <Route path="/policies" element={<PoliciesPage />} />
              <Route path="/policies/stage-targets" element={<PoliciesStageTargetsPage />} />
              <Route path="/policies/store-registration" element={<PoliciesStoreRegistrationPage />} />
            </Route>
            <Route path="*" element={<NotFound />} />
          </Routes>
        </Suspense>
      </OperatorRoot>
    </OperatorErrorBoundary>
  );
}
