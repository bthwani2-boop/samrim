import { Component, type ReactNode } from "react";
import { Route, Routes } from "react-router";
import { readIsolatedOperatorEntryConfig } from "../src/features/access/operator-entry-screen";
import OperatorRoot from "../src/providers/operator-root";
import OperatorPermissionPage from "./(workspace)/access/operators/[operatorId]/page";
import AccessPage from "./(workspace)/access/page";
import CaptainDetailPage from "./(workspace)/captains/[actorId]/page";
import CaptainsPage from "./(workspace)/captains/page";
import CaptainRegistrationsPage from "./(workspace)/captains/registrations/page";
import CatalogCategoriesPage from "./(workspace)/catalog/categories/page";
import CatalogPage from "./(workspace)/catalog/page";
import CatalogProductsPage from "./(workspace)/catalog/products/page";
import CatalogSharedProductsPage from "./(workspace)/catalog/shared-products/page";
import FinanceMerchantReceivablesPage from "./(workspace)/finance/merchant-commission-receivables/page";
import FinanceMerchantCommissionsPage from "./(workspace)/finance/merchant-store-commissions/page";
import FinancePage from "./(workspace)/finance/page";
import FinancePartnerReceivablesPage from "./(workspace)/finance/partner-commission-receivables/page";
import FinancePartnerCommissionsPage from "./(workspace)/finance/partner-store-commissions/page";
import HrEmployeeDetailPage from "./(workspace)/hr/employees/[employeeId]/page";
import HrEmployeesPage from "./(workspace)/hr/employees/page";
import HrPage from "./(workspace)/hr/page";
import OperatorWorkspaceLayout from "./(workspace)/layout";
import MarketingPage from "./(workspace)/marketing/page";
import MerchantsJoiningPage from "./(workspace)/merchants/joining/page";
import MerchantsPage from "./(workspace)/merchants/page";
import MerchantsPublicStoreDetailPage from "./(workspace)/merchants/public-stores/[storeId]/page";
import MerchantsPublicStoresPage from "./(workspace)/merchants/public-stores/page";
import MerchantsStoreDetailPage from "./(workspace)/merchants/stores/[storeId]/page";
import OperationsOrderPage from "./(workspace)/operations/[orderId]/page";
import OperationsPage from "./(workspace)/operations/page";
import OperationsStageTargetsPage from "./(workspace)/operations/stage-targets/page";
import OperationsStoreAvailabilityPage from "./(workspace)/operations/store-availability/page";
import PoliciesPage from "./(workspace)/policies/page";
import PoliciesStageTargetsPage from "./(workspace)/policies/stage-targets/page";
import PoliciesStoreRegistrationPage from "./(workspace)/policies/store-registration/page";
import WorkspaceHomePage from "./(workspace)/workspace/page";
import NotFound from "./not-found";
import OperatorEntryPage from "./page";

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
      </OperatorRoot>
    </OperatorErrorBoundary>
  );
}
