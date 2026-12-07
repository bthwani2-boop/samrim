"use client";

import { createContext, type ReactNode, useContext, useLayoutEffect, useState } from "react";
import { type OperatorWorkspaceState, observeOperatorWorkspace } from "./operator-workspace-lifecycle.ts";

const OperatorSessionContext = createContext<OperatorWorkspaceState>({ status: "checking", access: null });

/** The document has exactly one observer. Changing admission retires that
 * observer and its entire presentation subtree before another can start. */
export function OperatorSessionProvider({ enabled, children }: Readonly<{ enabled: boolean; children: ReactNode }>) {
  return <SessionScope key={enabled ? "enabled" : "disabled"} enabled={enabled}>{children}</SessionScope>;
}

function SessionScope({ enabled, children }: Readonly<{ enabled: boolean; children: ReactNode }>) {
  const [state, setState] = useState<OperatorWorkspaceState>(() => ({ status: enabled ? "checking" : "unavailable", access: null }));
  useLayoutEffect(() => {
    if (!enabled) return;
    return observeOperatorWorkspace(setState);
  }, [enabled]);
  return <OperatorSessionContext.Provider value={state}>{children}</OperatorSessionContext.Provider>;
}

export function useOperatorSession() { return useContext(OperatorSessionContext); }
