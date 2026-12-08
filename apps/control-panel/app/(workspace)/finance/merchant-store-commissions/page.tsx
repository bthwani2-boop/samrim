import { useSearchParams } from "react-router";
import CommercialAgreementReviewPage from "../../../../src/features/finance/commercial-agreement-review";

export default function Page() {
  const [searchParams] = useSearchParams();
  const query: Record<string, string | string[] | undefined> = {};
  for (const key of new Set(searchParams.keys())) {
    const all = searchParams.getAll(key);
    query[key] = all.length > 1 ? all : all[0];
  }
  return <CommercialAgreementReviewPage title="عمولات المتاجر والاشتراكات" query={query} />;
}
