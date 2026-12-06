"use client";

import { type BrowserOperatorWorkspaceAccess, createIdentityExpiryClock, identitySessionExpiryMilliseconds } from "@bthwani/identity";
import { type ReactNode, useEffect, useState } from "react";
import { operatorIdentity } from "./operator-browser-session";
import { useOperatorSession } from "./operator-session-context";

/** A route-local read projection. The owner SDKs authorize the operations;
 * the final family check only prevents stale private UI from being rendered. */
export function OperatorOwnerView<P>({ input, load }: Readonly<{ input: P; load: (input: P, access: BrowserOperatorWorkspaceAccess, signal: AbortSignal) => Promise<ReactNode> }>) {
  const state = useOperatorSession();
  const access = state.access;
  const [result, setResult] = useState<{ input: P; access: BrowserOperatorWorkspaceAccess; view: ReactNode } | null>(null);
  useEffect(() => {
    if (state.status !== "verified" || !access) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]);
    const now = createIdentityExpiryClock();
    void (async () => {
      try {
        const view = await load(input, access, signal);
        const current = await operatorIdentity.readOperatorAccess(signal, access.session);
        const expiry = identitySessionExpiryMilliseconds(current.session.sessionExpiresAt);
        if (current.originalOperator !== access.originalOperator || current.grants.length !== access.grants.length ||
            !access.grants.every(grant => current.grants.includes(grant)) || expiry === null || expiry <= now()) throw new Error("Workspace changed");
        signal.throwIfAborted();
        setResult({ input, access, view });
      } catch {
        if (!controller.signal.aborted) setResult({ input, access, view: <p role="alert">تعذر التحقق من بيانات المالك. أعد فتح الصفحة.</p> });
      }
    })();
    return () => controller.abort();
  }, [input, access, load, state.status]);
  if (!access || !result || result.input !== input || result.access !== access) return <p role="status">جارٍ التحقق من البيانات.</p>;
  return <>{result.view}</>;
}
