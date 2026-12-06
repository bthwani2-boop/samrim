"use client";
import type { BrowserOperatorWorkspaceAccess } from "@bthwani/identity";
import { isOperatorActorId } from "@bthwani/identity";
import styles from "../operator-shell/operator-shell.module.css";
import { admitsRouteQuery } from "../route-admission/query.ts";
import { operatorIdentity, operatorOwnerOrigins } from "../session/operator-browser-session";
import { OperatorOwnerView } from "../session/operator-owner-view";
import OperatorPermissionSummary from "./operator-permission-summary";
import OperatorWorkspaceGate from "./operator-workspace-gate";

async function load({ searchParams }: Readonly<{
  searchParams: Promise<{ actorId?: string | string[] }>;
}>, browserAccess: BrowserOperatorWorkspaceAccess, signal: AbortSignal) {
  if (!browserAccess.originalOperator) return <OperatorWorkspaceGate hasWorkspace />;
  const permissions = await operatorIdentity.reviewOperatorPermissions(signal, browserAccess.session, browserAccess.session.actorId);
  const query = await searchParams;
  const admitted = admitsRouteQuery(query, ["actorId"]);
  const actorId = admitted ? query.actorId : undefined;
  if (isOperatorActorId(actorId)) window.location.replace(`/access/operators/${actorId}`);
  return (
    <main className={styles.workspace}>
      <h1>الوصول والصلاحيات</h1>
      <form action="/access" method="get">
        <label htmlFor="operator-review-actor">معرّف مشغّل في Identity</label>{" "}
        <input id="operator-review-actor" name="actorId" type="text" dir="ltr" required
          maxLength={128} spellCheck={false} autoComplete="off" />{" "}
        <button type="submit">عرض الصلاحيات</button>
      </form>
      {(!admitted || actorId !== undefined) && <p role="alert">أدخل معرّف مشغّل صالحًا.</p>}
      <h2>صلاحيات حسابك</h2>
      <OperatorPermissionSummary permissions={permissions} />
    </main>
  );
}

export default function AccessWorkspace(props: Parameters<typeof load>[0]) { return <OperatorOwnerView input={props} load={load} />; }
