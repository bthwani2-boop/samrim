import EmployeeDetail from "../../../../../src/features/hr/employee-detail";

export default async function Page({ params, searchParams }: Readonly<{ params: Promise<{ employeeId: string }>; searchParams: Promise<{ beforeVersion?: string | string[] }> }>) {
  const { employeeId } = await params;
  const { beforeVersion } = await searchParams;
  return <EmployeeDetail id={employeeId} {...(beforeVersion === undefined ? {} : { beforeVersion: typeof beforeVersion === "string" ? beforeVersion : "" })} />;
}
