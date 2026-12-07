"use client";

import type { ReactNode } from "react";
import OperatorShell from "../features/operator-shell/operator-shell";
import { OperatorSessionProvider, useOperatorSession } from "../features/session/operator-session-context";
import { OperatorAppearanceControl, OperatorAppearanceProvider } from "./operator-appearance-provider";

function OperatorFrame({ children, cspNonce }: Readonly<{ children: ReactNode; cspNonce: string }>) {
  const { access } = useOperatorSession();
  return <OperatorAppearanceProvider cspNonce={cspNonce} operatorActorId={access?.session.actorId ?? null}>
    <OperatorShell appearanceControl={<OperatorAppearanceControl />}>{children}</OperatorShell>
  </OperatorAppearanceProvider>;
}

export default function OperatorRoot({ children, cspNonce, enabled }: Readonly<{ children: ReactNode; cspNonce: string; enabled: boolean }>) {
  return <OperatorSessionProvider enabled={enabled}>
    <OperatorFrame cspNonce={cspNonce}>{children}</OperatorFrame>
  </OperatorSessionProvider>;
}
