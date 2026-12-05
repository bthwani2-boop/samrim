import CaptainsWorkspace from "../../../src/features/captains/captains-workspace";
import WorkspaceUnavailable from "../../../src/features/operator-shell/workspace-unavailable";
import { currentOperatorAccess } from "../../../src/server/current-operator-access";

export default async function Page() {
  const access = await currentOperatorAccess();
  if (!access?.grants.includes("operations")) {
    return <WorkspaceUnavailable title="الكباتن" description="تتطلب مراجعة الكابتن صلاحية العمليات الحالية." reason="access-unverified" />;
  }
  return <CaptainsWorkspace key={access.actorId} operatorId={access.actorId} title="الكباتن" />;
}
