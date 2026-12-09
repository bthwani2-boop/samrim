import PublishedOffers from "../../../../src/features/catalog/published-offers";
import { useRouteQuery } from "../../../../src/features/navigation/route-query";

export default function Page() {
  return <PublishedOffers pathname="/catalog/products" searchParams={useRouteQuery()} />;
}
