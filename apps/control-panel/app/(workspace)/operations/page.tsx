import { useRouteQuery } from "../../../src/features/navigation/route-query";
import OrdersWorkspace from "../../../src/features/operations/orders-workspace";

export default function Page() {
  return <OrdersWorkspace searchParams={useRouteQuery()} />;
}
