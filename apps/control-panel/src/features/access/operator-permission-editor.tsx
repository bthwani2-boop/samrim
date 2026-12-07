"use client";
import type { BrowserOperatorWorkspaceAccess } from "@bthwani/identity";
import { IdentityClientError, isOperatorActorId, type OperatorPermissionRevision } from "@bthwani/identity";
import Link from "next/link";
import styles from "../operator-shell/operator-shell.module.css";
import { operatorIdentity } from "../session/operator-browser-session";
import { OperatorOwnerView } from "../session/operator-owner-view";
import OperatorPermissionForm from "./operator-permission-form";
import OperatorPermissionSummary from "./operator-permission-summary";
import OperatorWorkspaceGate from "./operator-workspace-gate";

async function load({ actorId }: Readonly<{ actorId: string }>, browserAccess: BrowserOperatorWorkspaceAccess, signal: AbortSignal) {
  type Review = { status: "available"; originalActorId: string; permissions: readonly OperatorPermissionRevision[] } | { status: "invalid" | "denied" | "notFound" | "unavailable" };
  let review: Review = { status: "invalid" };
  if (!browserAccess.originalOperator) review = { status: "denied" };
  else if (isOperatorActorId(actorId)) {
    try {
      const permissions = await operatorIdentity.reviewOperatorPermissions(signal, browserAccess.session, actorId);
      review = { status: "available", originalActorId: browserAccess.session.actorId, permissions };
    } catch (error) {
      review = { status: error instanceof IdentityClientError && error.status === 404 ? "notFound"
        : error instanceof IdentityClientError && [401,403].includes(error.status) ? "denied" : "unavailable" };
    }
  }
  if (review.status === "denied") return <OperatorWorkspaceGate hasWorkspace />;
  const errors = {
    notFound: "لا يوجد مشغّل نشط بهذا المعرّف.",
    invalid: "معرّف المشغّل غير صالح.",
    unavailable: "تعذّرت قراءة الصلاحيات من Identity. أعد تحميل الصفحة للمحاولة.",
  };
  return (
    <main className={styles.workspace}>
      <Link prefetch={false} href="/access">الوصول والصلاحيات</Link>
      <h1>صلاحيات المشغّل</h1>
      {review.status === "available" ? (
        <>
          <p>معرّف المشغّل <bdi>{actorId}</bdi></p>
          <OperatorPermissionSummary permissions={review.permissions} />
          {actorId !== review.originalActorId && (
            <OperatorPermissionForm key={JSON.stringify([browserAccess.session.actorId, browserAccess.session.familyId, actorId])} session={browserAccess.session} actorId={actorId} originalActorId={review.originalActorId}
              permissions={review.permissions} />
          )}
        </>
      ) : <p role="alert">{errors[review.status]}</p>}
    </main>
  );
}

export default function OperatorPermissionEditor(props: Parameters<typeof load>[0]) { return <OperatorOwnerView input={props} load={load} />; }
