import { Navigate, useParams } from "react-router";
import { useRouteQuery } from "../../../../src/features/navigation/route-query";
import { orderPreparationHref } from "../../../../src/features/operations/order-selection";
import NotFound from "../../../not-found";

export default function Page() {
  const { orderId = "" } = useParams<{ orderId: string }>();
  const query = useRouteQuery();
  const href = orderPreparationHref(orderId, query);
  if (href === null) return <NotFound />;
  return <Navigate to={href} replace />;
}
