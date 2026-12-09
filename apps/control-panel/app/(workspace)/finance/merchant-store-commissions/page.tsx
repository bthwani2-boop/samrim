import CommercialAgreementReviewPage from "../../../../src/features/finance/commercial-agreement-review";
import { useRouteQuery } from "../../../../src/features/navigation/route-query";

export default function Page() {
  const query = useRouteQuery();
  return <CommercialAgreementReviewPage title="عمولات المتاجر والاشتراكات" query={query} />;
}
