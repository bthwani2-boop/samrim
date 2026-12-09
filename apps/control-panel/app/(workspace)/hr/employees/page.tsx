import EmployeesWorkspace from "../../../../src/features/hr/employees-workspace";
import { useRouteQuery } from "../../../../src/features/navigation/route-query";

export default function Page() {
  return <EmployeesWorkspace searchParams={useRouteQuery()} />;
}
