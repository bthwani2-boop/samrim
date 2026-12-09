import { useRouteQuery } from "../../../../src/features/navigation/route-query";
import StageTargetWorkspace from "../../../../src/features/operations/stage-target-workspace";

export default function StageTargetPoliciesPage() {
  return <StageTargetWorkspace searchParams={useRouteQuery()} manage />;
}
