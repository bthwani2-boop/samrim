"use client";

import type { BrowserOperatorWorkspaceAccess } from "@bthwani/identity";
import { type ReactNode, useLayoutEffect, useMemo, useState } from "react";
import { useOperatorSession } from "./operator-session-context";
import { sameOperatorWorkspaceAccess } from "./operator-workspace-lifecycle";

/** Route-local presentation only. The document's original admission owns
 * the lifetime of each projection and its final Identity observation.
 * During revalidation retain the same-scope subtree concealed and inert. */
export function OperatorOwnerView<P>({ input, load }: Readonly<{ input: P; load: (input: P, access: BrowserOperatorWorkspaceAccess, signal: AbortSignal) => Promise<ReactNode> }>) {
  const state = useOperatorSession();
  const { status, access } = state;
  const proof = state.status === "verified" ? state : null;
  const request = useMemo(() => ({ input, load, status, access, proof }), [input, load, status, access, proof]);
  const [result, setResult] = useState<{ request: typeof request; view: ReactNode } | null>(null);

  useLayoutEffect(() => {
    const admitted = request.proof;
    if (!admitted) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]);
    void (async () => {
      try {
        const view = await admitted.readProjection(signal, () => request.load(request.input, admitted.access, signal));
        if (!admitted.current()) return;
        signal.throwIfAborted();
        setResult({ request, view });
      } catch {
        if (!controller.signal.aborted && admitted.current()) {
          setResult({ request, view: <p role="alert">تعذر التحقق من بيانات المالك. أعد فتح الصفحة.</p> });
        }
      }
    })();
    return () => controller.abort();
  }, [request]);

  const retained = result && access && result.request.access &&
    result.request.input === input && result.request.load === load &&
    sameOperatorWorkspaceAccess(result.request.access, access) ? result : null;
  const current = !!proof?.current() && retained?.request === request;
  return <>
    {!current && <p role="status">جارٍ التحقق من البيانات.</p>}
    {retained && <div hidden={!current} inert={!current} style={{ display: current ? "contents" : "none" }}>
      {retained.view}
    </div>}
  </>;
}
