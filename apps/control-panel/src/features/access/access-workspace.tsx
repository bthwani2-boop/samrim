import { isOperatorActorId } from "@bthwani/identity";
import { redirect } from "next/navigation";
import { currentOriginalOperatorPermissionState } from "../../server/current-operator-access";
import styles from "../operator-shell/operator-shell.module.css";
import { admitsRouteQuery } from "../route-admission/query.ts";
import OperatorPermissionSummary from "./operator-permission-summary";
import OperatorWorkspaceGate from "./operator-workspace-gate";

export default async function AccessWorkspace({ searchParams }: Readonly<{
  searchParams: Promise<{ actorId?: string | string[] }>;
}>) {
  const original = await currentOriginalOperatorPermissionState();
  if (original.status !== "verified") return <OperatorWorkspaceGate
    hasWorkspace={original.status !== "signed-out"} identityUnavailable={original.status === "unavailable"} />;
  const query = await searchParams;
  const admitted = admitsRouteQuery(query, ["actorId"]);
  const actorId = admitted ? query.actorId : undefined;
  if (isOperatorActorId(actorId)) redirect(`/access/operators/${actorId}`);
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
      <OperatorPermissionSummary permissions={original.permissions} />
    </main>
  );
}
