"use client";

import { type BrowserOperatorWorkspaceAccess, createIdentityExpiryClock, identitySessionExpiryMilliseconds } from "@bthwani/identity";
import { type ReactNode, useLayoutEffect, useMemo, useState } from "react";
import { operatorIdentity } from "./operator-browser-session";
import { useOperatorSession } from "./operator-session-context";
import { sameOperatorWorkspaceAccess } from "./operator-workspace-lifecycle";

/** Route-local presentation admission. Owner SDKs authorize every operation.
 * A projection belongs to one verification generation, not merely an actor
 * or a reused access object. During revalidation the same-route subtree is
 * retained but concealed and inert; a different scope is never retained. */
export function OperatorOwnerView<P>({ input, load }: Readonly<{ input: P; load: (input: P, access: BrowserOperatorWorkspaceAccess, signal: AbortSignal) => Promise<ReactNode> }>) {
  const { status, access } = useOperatorSession();
  // Discarding this memo is safe: it requires another owner read and never
  // makes old evidence current.
  const request = useMemo(() => ({ input, load, status, access }), [input, load, status, access]);
  const [result, setResult] = useState<{ request: typeof request; view: ReactNode } | null>(null);

  useLayoutEffect(() => {
    if (request.status !== "verified" || !request.access) return;
    const scope = request.access;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]);
    const now = createIdentityExpiryClock();
    void (async () => {
      try {
        const view = await request.load(request.input, scope, signal);
        const current = await operatorIdentity.readOperatorAccess(signal, scope.session);
        const expiry = identitySessionExpiryMilliseconds(current.session.sessionExpiresAt);
        if (!sameOperatorWorkspaceAccess(scope, current) || expiry === null || expiry <= now()) throw new Error("Workspace changed");
        signal.throwIfAborted();
        setResult({ request, view });
      } catch {
        if (!controller.signal.aborted) setResult({ request, view: <p role="alert">تعذر التحقق من بيانات المالك. أعد فتح الصفحة.</p> });
      }
    })();
    return () => controller.abort();
  }, [request]);

  const retained = result && access && result.request.access &&
    result.request.input === input && result.request.load === load &&
    sameOperatorWorkspaceAccess(result.request.access, access) ? result : null;
  const current = status === "verified" && retained?.request === request;
  return <>
    {!current && <p role="status">جارٍ التحقق من البيانات.</p>}
    {retained && <div hidden={!current} inert={!current} style={{ display: current ? "contents" : "none" }}>
      {retained.view}
    </div>}
  </>;
}
