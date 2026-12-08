import { useParams } from "react-router";
import EmployeeDetail from "../../../../../src/features/hr/employee-detail";

export default function Page({
  searchParams,
}: Readonly<{ searchParams: Promise<{ beforeVersion?: string | string[] }> }>) {
  const { employeeId = "" } = useParams<{ employeeId: string }>();
  return <EmployeeDetail id={employeeId} searchParams={searchParams} />;
}
