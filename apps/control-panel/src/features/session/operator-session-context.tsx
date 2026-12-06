"use client";

import { createContext, type ReactNode, useContext } from "react";
import type { OperatorWorkspaceState } from "./operator-workspace-lifecycle.ts";

const OperatorSessionContext = createContext<OperatorWorkspaceState>({ status: "checking", access: null });
export function OperatorSessionProvider({ state, children }: Readonly<{ state: OperatorWorkspaceState; children: ReactNode }>) {
  return <OperatorSessionContext.Provider value={state}>{children}</OperatorSessionContext.Provider>;
}
export function useOperatorSession() { return useContext(OperatorSessionContext); }
