import { Outlet, useLocation } from "react-router";
import OperatorWorkspaceGate from "../../src/features/access/operator-workspace-gate";
import { canEnterOperatorWorkspace } from "../../src/features/navigation/workspace-registry";
import { useOperatorSession } from "../../src/features/session/operator-session-context";

export default function OperatorWorkspaceLayout() {
  const state = useOperatorSession();
  const { pathname } = useLocation();
  if (state.status === "checking" && !state.access) return <p role="status">جارٍ التحقق من الجلسة.</p>;
  const access = state.access;
  if (!access || !canEnterOperatorWorkspace(access.grants, pathname ?? "", access.originalOperator)) {
    return (
      <OperatorWorkspaceGate
        hasWorkspace={Boolean(access?.grants.length || access?.originalOperator)}
        identityUnavailable={state.status === "unavailable"}
      />
    );
  }
  return <Outlet />;
}
