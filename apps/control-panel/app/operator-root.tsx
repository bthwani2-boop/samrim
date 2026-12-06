"use client";

import { type ReactNode, useEffect, useState } from "react";
import OperatorShell from "../src/features/operator-shell/operator-shell";
import { OperatorSessionProvider } from "../src/features/session/operator-session-context";
import { type OperatorWorkspaceState, observeOperatorWorkspace } from "../src/features/session/operator-workspace-lifecycle";
import { OperatorAppearanceControl, Providers } from "./providers";

export default function OperatorRoot({ children, cspNonce, enabled }: Readonly<{ children: ReactNode; cspNonce: string; enabled: boolean }>) {
  const [state, setState] = useState<OperatorWorkspaceState>({ status: enabled ? "checking" : "unavailable", access: null });
  useEffect(() => {
    if (!enabled) { setState({ status: "unavailable", access: null }); return; }
    return observeOperatorWorkspace(setState);
  }, [enabled]);
  const access = state.access;
  return <OperatorSessionProvider state={state}>
    <Providers cspNonce={cspNonce} operatorActorId={access?.session.actorId ?? null}>
      <OperatorShell verifiedGrants={access?.grants ?? null} originalOperator={access?.originalOperator ?? false}
        verifiedActorId={access?.session.actorId ?? null}
        appearanceControl={<OperatorAppearanceControl />}>{children}</OperatorShell>
    </Providers>
  </OperatorSessionProvider>;
}
