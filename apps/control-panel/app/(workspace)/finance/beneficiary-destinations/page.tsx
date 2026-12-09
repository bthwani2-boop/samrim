import BeneficiaryDestinationReviewPage from "../../../../src/features/finance/beneficiary-destination-review";
import { useRouteQuery } from "../../../../src/features/navigation/route-query";

export default function Page() {
  const query = useRouteQuery();
  return <BeneficiaryDestinationReviewPage title="وجهات الاستلام للمستفيدين" query={query} />;
}
