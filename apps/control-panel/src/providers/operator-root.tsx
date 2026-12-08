import type { ReactNode } from "react";
import OperatorShell from "../features/operator-shell/operator-shell";
import { OperatorSessionProvider, useOperatorSession } from "../features/session/operator-session-context";
import { OperatorAppearanceControl, OperatorAppearanceProvider } from "./operator-appearance-provider";

function OperatorFrame({ children }: Readonly<{ children: ReactNode }>) {
  const { access } = useOperatorSession();
  return (
    <OperatorAppearanceProvider operatorActorId={access?.session.actorId ?? null}>
      <OperatorShell appearanceControl={<OperatorAppearanceControl />}>{children}</OperatorShell>
    </OperatorAppearanceProvider>
  );
}

export default function OperatorRoot({ children, enabled }: Readonly<{ children: ReactNode; enabled: boolean }>) {
  return (
    <OperatorSessionProvider enabled={enabled}>
      <OperatorFrame>{children}</OperatorFrame>
    </OperatorSessionProvider>
  );
}
