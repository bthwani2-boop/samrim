import { Component, type ReactNode, useMemo } from "react";
import { Route, Routes, useParams, useSearchParams } from "react-router";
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

type QueryRecord = Record<string, string | string[] | undefined>;

function useRoutePromises<P extends Record<string, string | undefined>>() {
  const params = useParams<P>();
  const [searchParams] = useSearchParams();
  const paramsKey = JSON.stringify(params);
  const searchKey = searchParams.toString();
  const paramsPromise = useMemo(() => Promise.resolve(JSON.parse(paramsKey) as Record<string, string>), [paramsKey]);
  const searchPromise = useMemo(() => {
    const parsed = new URLSearchParams(searchKey);
    const query: QueryRecord = {};
    for (const key of new Set(parsed.keys())) {
      const all = parsed.getAll(key);
      query[key] = all.length > 1 ? all : all[0];
    }
    return Promise.resolve(query);
  }, [searchKey]);
  return { paramsPromise, searchPromise };
}

function WithSearch({ render }: Readonly<{ render: (searchParams: Promise<QueryRecord>) => ReactNode }>) {
  const { searchPromise } = useRoutePromises();
  return <>{render(searchPromise)}</>;
}

function WithParams<P extends Record<string, string>>({
  render,
}: Readonly<{ render: (params: Promise<P>, searchParams: Promise<QueryRecord>) => ReactNode }>) {
  const { paramsPromise, searchPromise } = useRoutePromises<P>();
  return <>{render(paramsPromise as Promise<P>, searchPromise)}</>;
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
        <Routes>
          <Route path="/" element={<OperatorEntryPage />} />
          <Route element={<OperatorWorkspaceLayout />}>
            <Route path="/workspace" element={<WithSearch render={sp => <WorkspaceHomePage searchParams={sp} />} />} />
            <Route path="/access" element={<WithSearch render={sp => <AccessPage searchParams={sp} />} />} />
            <Route path="/access/operators/:operatorId" element={<OperatorPermissionPage />} />
            <Route path="/captains" element={<CaptainsPage />} />
            <Route path="/captains/registrations" element={<WithSearch render={sp => <CaptainRegistrationsPage searchParams={sp} />} />} />
            <Route path="/captains/:actorId" element={<WithParams<{ actorId: string }> render={p => <CaptainDetailPage params={p} />} />} />
            <Route path="/catalog" element={<WithSearch render={sp => <CatalogPage searchParams={sp} />} />} />
            <Route path="/catalog/categories" element={<WithSearch render={sp => <CatalogCategoriesPage searchParams={sp} />} />} />
            <Route path="/catalog/products" element={<WithSearch render={sp => <CatalogProductsPage searchParams={sp} />} />} />
            <Route path="/catalog/shared-products" element={<WithSearch render={sp => <CatalogSharedProductsPage searchParams={sp} />} />} />
            <Route path="/finance" element={<FinancePage />} />
            <Route path="/finance/merchant-store-commissions" element={<FinanceMerchantCommissionsPage />} />
            <Route path="/finance/merchant-commission-receivables" element={<FinanceMerchantReceivablesPage />} />
            <Route path="/finance/partner-store-commissions" element={<FinancePartnerCommissionsPage />} />
            <Route path="/finance/partner-commission-receivables" element={<FinancePartnerReceivablesPage />} />
            <Route path="/hr" element={<HrPage />} />
            <Route path="/hr/employees" element={<WithSearch render={sp => <HrEmployeesPage searchParams={sp} />} />} />
            <Route path="/hr/employees/:employeeId" element={<WithSearch render={sp => <HrEmployeeDetailPage searchParams={sp} />} />} />
            <Route path="/marketing" element={<WithSearch render={sp => <MarketingPage searchParams={sp} />} />} />
            <Route path="/merchants" element={<WithSearch render={sp => <MerchantsPage searchParams={sp} />} />} />
            <Route path="/merchants/joining" element={<WithSearch render={sp => <MerchantsJoiningPage searchParams={sp} />} />} />
            <Route path="/merchants/public-stores" element={<WithSearch render={sp => <MerchantsPublicStoresPage searchParams={sp} />} />} />
            <Route
              path="/merchants/public-stores/:storeId"
              element={<WithParams<{ storeId: string }> render={(p, sp) => <MerchantsPublicStoreDetailPage params={p} searchParams={sp} />} />}
            />
            <Route
              path="/merchants/stores/:storeId"
              element={<WithParams<{ storeId: string }> render={(p, sp) => <MerchantsStoreDetailPage params={p} searchParams={sp} />} />}
            />
            <Route path="/operations" element={<WithSearch render={sp => <OperationsPage searchParams={sp} />} />} />
            <Route path="/operations/stage-targets" element={<WithSearch render={sp => <OperationsStageTargetsPage searchParams={sp} />} />} />
            <Route path="/operations/store-availability" element={<WithSearch render={sp => <OperationsStoreAvailabilityPage searchParams={sp} />} />} />
            <Route path="/operations/:orderId" element={<OperationsOrderPage />} />
            <Route path="/policies" element={<PoliciesPage />} />
            <Route path="/policies/stage-targets" element={<WithSearch render={sp => <PoliciesStageTargetsPage searchParams={sp} />} />} />
            <Route path="/policies/store-registration" element={<PoliciesStoreRegistrationPage />} />
          </Route>
          <Route path="*" element={<NotFound />} />
        </Routes>
      </OperatorRoot>
    </OperatorErrorBoundary>
  );
}
