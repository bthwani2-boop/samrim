import StageTargetWorkspace from "../../../../src/features/operations/stage-target-workspace";

export default function StageTargetPoliciesPage({ searchParams }: PageProps<"/policies/stage-targets">) {
  return <StageTargetWorkspace searchParams={searchParams} manage />;
}
