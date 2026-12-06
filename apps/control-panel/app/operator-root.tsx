"use client";

import { type ReactNode, useEffect, useState } from "react";
import OperatorShell from "../src/features/operator-shell/operator-shell";
import { OperatorSessionProvider } from "../src/features/session/operator-session-context";
import { type OperatorWorkspaceState, observeOperatorWorkspace } from "../src/features/session/operator-workspace-lifecycle";
import { OperatorAppearanceControl, OperatorAppearanceProvider } from "../src/providers/operator-appearance-provider";

export default function OperatorRoot({ children, cspNonce, enabled }: Readonly<{ children: ReactNode; cspNonce: string; enabled: boolean }>) {
  const [state, setState] = useState<OperatorWorkspaceState>({ status: enabled ? "checking" : "unavailable", access: null });
  useEffect(() => {
    if (!enabled) { setState({ status: "unavailable", access: null }); return; }
    return observeOperatorWorkspace(setState);
  }, [enabled]);
  const access = state.access;
  return <OperatorSessionProvider state={state}>
    <OperatorAppearanceProvider cspNonce={cspNonce} operatorActorId={access?.session.actorId ?? null}>
      <OperatorShell appearanceControl={<OperatorAppearanceControl />}>{children}</OperatorShell>
    </OperatorAppearanceProvider>
  </OperatorSessionProvider>;
}
