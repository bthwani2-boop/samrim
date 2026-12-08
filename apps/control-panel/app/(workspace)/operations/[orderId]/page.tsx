import { Navigate, useParams, useSearchParams } from "react-router";
import { orderPreparationHref } from "../../../../src/features/operations/order-selection";
import NotFound from "../../../not-found";

export default function Page() {
  const { orderId = "" } = useParams<{ orderId: string }>();
  const [searchParams] = useSearchParams();
  const query: Record<string, string | string[] | undefined> = {};
  for (const key of new Set(searchParams.keys())) {
    const all = searchParams.getAll(key);
    query[key] = all.length > 1 ? all : all[0];
  }
  const href = orderPreparationHref(orderId, query);
  if (href === null) return <NotFound />;
  return <Navigate to={href} replace />;
}
