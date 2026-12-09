import CommissionReceivablesReviewPage from "../../../../src/features/finance/commission-receivables-review";
import { useRouteQuery } from "../../../../src/features/navigation/route-query";

export default function Page() {
  const query = useRouteQuery();
  return <CommissionReceivablesReviewPage title="ذمم عمولات التجار" query={query} />;
}
