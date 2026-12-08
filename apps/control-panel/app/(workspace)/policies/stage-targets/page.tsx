import StageTargetWorkspace from "../../../../src/features/operations/stage-target-workspace";

export default function StageTargetPoliciesPage({
  searchParams,
}: Readonly<{ searchParams: Promise<Record<string, string | string[] | undefined>> }>) {
  return <StageTargetWorkspace searchParams={searchParams} manage />;
}
