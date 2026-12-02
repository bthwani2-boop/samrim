import { isIdentityCredential } from "@bthwani/identity";
import { cookies, headers } from "next/headers";
import type { ReactNode } from "react";
import OperatorWorkspaceGate from "../../src/features/access/operator-workspace-gate";
import { findWorkspaceEntry } from "../../src/features/navigation/workspace-registry";
import { canEnterOperatorWorkspace } from "../../src/features/session/operator-permissions";
import { currentOperatorAccessState, currentOriginalOperatorPermissionState } from "../../src/server/current-operator-access";
import { operatorCredentialNames, resolveIsolatedOperatorConfig } from "../../src/server/operator-passkey-config";

// The proxy overwrites x-bthwani-route with the actual URL (not a client claim).
// The session and each effective scope are read from Identity on every request.
// These pages contain no privileged domain data until each DSH/WLT owner API
// independently enforces resource authorization.
export default async function OperatorWorkspaceLayout({ children }: Readonly<{ children: ReactNode }>) {
  const [state, requestHeaders, originalOperator] = await Promise.all([
    currentOperatorAccessState(), headers(), currentOriginalOperatorPermissionState(),
  ]);
  const access = state.status === "verified" ? state.access : null;
  const pathname = requestHeaders.get("x-bthwani-route") ?? "";
  const originalRequired = findWorkspaceEntry(pathname)?.href === "/access";
  const allowed = access !== null && canEnterOperatorWorkspace(
    access.grants, pathname, originalOperator.status === "verified",
  );
  const config = resolveIsolatedOperatorConfig(process.env);
  const signedOut = state.status === "signed-out" || (originalRequired && originalOperator.status === "signed-out");
  const recoverable = signedOut && config !== null &&
    requestHeaders.get("host") === new URL(config.browserOrigin).host &&
    isIdentityCredential((await cookies()).get(operatorCredentialNames(config).refresh)?.value ?? "");
  if (!allowed) return <OperatorWorkspaceGate hasWorkspace={!signedOut && Boolean(access?.grants.length)}
    identityUnavailable={state.status === "unavailable" || (originalRequired && originalOperator.status === "unavailable")}
    recoverable={recoverable} />;
  return <>{children}</>;
}
