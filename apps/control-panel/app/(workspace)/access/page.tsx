import AccessWorkspace from "../../../src/features/access/access-workspace";
import { useRouteQuery } from "../../../src/features/navigation/route-query";

export default function Page() {
  return <AccessWorkspace searchParams={useRouteQuery()} />;
}
