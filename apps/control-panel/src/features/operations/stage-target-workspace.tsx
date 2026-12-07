"use client";

import {
  createBrowserOperatorOrderStageTarget, DshPublicError, dshDevelopmentBrowserOrigin, isDshSafeVersionCursor,
  isOrderStageScope, type OrderPreparation, type OrderStageTarget, orderInitialStages, orderReadyStages,
} from "@bthwani/dsh";
import { captureJsonRecord } from "@bthwani/http-json";
import { type BrowserOperatorWorkspaceAccess, identityDevelopmentBrowserOrigin } from "@bthwani/identity";
import Form from "next/form";
import styles from "../operator-shell/operator-shell.module.css";
import WorkspaceUnavailable from "../operator-shell/workspace-unavailable";
import StageTargetApprovalForm from "../policies/stage-target-approval-form";
import { OperatorOwnerView } from "../session/operator-owner-view";
import { StageTargetSummary, stageLabels } from "./stage-target-summary";

type Mode = OrderPreparation["fulfillmentMode"];
const modeLabels: Record<Mode, string> = {
  BTHWANI_CAPTAIN: "توصيل بثواني",
  PARTNER_CAPTAIN: "توصيل المتجر",
  CUSTOMER_PICKUP: "استلام من المتجر",
};

function parseQuery(input: unknown) {
  const query = captureJsonRecord(input, [], ["scope", "version"]);
  if (!query) return { kind: "invalid" } as const;
  if (!Object.keys(query).length) return { kind: "empty" } as const;
  const { scope, version } = query;
  if (typeof scope !== "string" || scope.length > 64) return { kind: "invalid" } as const;
  const [mode, stage, ...extra] = scope.split(":");
  if (extra.length || !isOrderStageScope(mode, stage) ||
      (Object.hasOwn(query, "version") && version !== "" && !isDshSafeVersionCursor(version))) {
    return { kind: "invalid" } as const;
  }
  return {
    kind: "selected", scope, mode: mode as Mode, stage: stage as OrderPreparation["stage"],
    version: typeof version === "string" && version !== "" ? Number(version) : undefined,
  } as const;
}

type Input = Readonly<{ searchParams: Promise<Record<string, string | string[] | undefined>>; manage?: true }>;

async function load({ searchParams, manage }: Input, access: BrowserOperatorWorkspaceAccess, signal: AbortSignal) {
  if (!access.grants.includes("operations") || !access.grants.includes("platform_policies")) {
    return <WorkspaceUnavailable title="سياسات توقيت مراحل الطلب" description="تتطلب قراءة السياسة صلاحيتَي العمليات وسياسات المنصة." reason="access-unverified" />;
  }
  const query = parseQuery(await searchParams);
  let target: OrderStageTarget | undefined;
  let notice = "";
  if (query.kind === "invalid") notice = "اختر نوع التنفيذ والمرحلة، وأدخل رقم إصدار صحيحًا عند البحث في السجل.";
  if (query.kind === "selected") {
    try {
      if (!dshDevelopmentBrowserOrigin) throw new DshPublicError(503, "OWNER_UNAVAILABLE");
      const read = createBrowserOperatorOrderStageTarget(identityDevelopmentBrowserOrigin, dshDevelopmentBrowserOrigin, access.session);
      target = (await read(signal, query.mode, query.stage, query.version)).value;
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof DshPublicError && (error.status === 401 || error.status === 403)) {
        notice = "صلاحية قراءة السياسة غير متاحة في الجلسة الحالية.";
      } else if (error instanceof DshPublicError && error.status === 404 && query.version !== undefined) {
        notice = "الإصدار المطلوب غير موجود لهذه المرحلة ونوع التنفيذ.";
      } else {
        notice = "تعذّرت قراءة سياسة وقت المرحلة من خدمة الطلبات.";
      }
    }
  }
  const scope = query.kind === "selected" ? query.scope : "";
  const version = query.kind === "selected" ? query.version : undefined;
  return (
    <main className={styles.workspace} aria-labelledby="stage-policies-heading">
      <h1 id="stage-policies-heading">سياسات توقيت مراحل الطلب</h1>
      <Form action={manage ? "/policies/stage-targets" : "/operations/stage-targets"} key={JSON.stringify([scope, version])} prefetch={false}
        aria-label="البحث في سياسات توقيت مراحل الطلب"
        style={{ display: "flex", flexWrap: "wrap", alignItems: "end", gap: "0.75rem", marginBlock: "1rem" }}>
        <label style={{ display: "grid", gap: "0.25rem" }}>
          نوع التنفيذ والمرحلة
          <select name="scope" required defaultValue={scope} style={{ minHeight: 44 }}>
            <option value="">اختر المرحلة</option>
            {(Object.keys(orderReadyStages) as Mode[]).map(mode => (
              <optgroup key={mode} label={modeLabels[mode]}>
                {[...orderInitialStages, orderReadyStages[mode]].map(stage => (
                  <option key={stage} value={`${mode}:${stage}`}>{stageLabels[stage]}</option>
                ))}
              </optgroup>
            ))}
          </select>
        </label>
        <label style={{ display: "grid", gap: "0.25rem" }}>
          رقم الإصدار (اختياري)
          <input name="version" inputMode="numeric" pattern="[1-9][0-9]{0,15}" maxLength={16} dir="ltr"
            defaultValue={version ?? ""} style={{ minHeight: 44 }} />
        </label>
        <button type="submit" style={{ minHeight: 44 }}>قراءة السياسة</button>
      </Form>
      {notice && <p role="alert">{notice}</p>}
      {target && <section aria-labelledby="stage-policy-result">
        <h2 id="stage-policy-result">{version === undefined ? "السياسة الحالية" : "الإصدار المطلوب"}</h2>
        <p>{modeLabels[target.fulfillmentMode]} · {stageLabels[target.stage]}</p>
        <StageTargetSummary target={target} />
        {manage && version === undefined && <StageTargetApprovalForm target={target} session={access.session}
          key={JSON.stringify([access.session.actorId, access.session.familyId, scope, target.version])} />}
      </section>}
    </main>
  );
}

export default function StageTargetWorkspace(props: Input) {
  return <OperatorOwnerView input={props} load={load} />;
}
