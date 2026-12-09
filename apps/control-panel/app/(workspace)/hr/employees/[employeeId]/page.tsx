import { useParams } from "react-router";
import EmployeeDetail from "../../../../../src/features/hr/employee-detail";
import { useRouteQuery } from "../../../../../src/features/navigation/route-query";

export default function Page() {
  const { employeeId = "" } = useParams<{ employeeId: string }>();
  return <EmployeeDetail id={employeeId} searchParams={useRouteQuery()} />;
}
