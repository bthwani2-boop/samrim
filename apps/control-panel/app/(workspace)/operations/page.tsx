import { DshPublicError, isOrderId, isPublicId, type OrderPreparation, readOrderPreparation } from "@bthwani/dsh";
import OrdersWorkspace from "../../../src/features/operations/orders-workspace";
import WorkspaceUnavailable from "../../../src/features/operator-shell/workspace-unavailable";
import { admitsRouteQuery } from "../../../src/features/route-admission/query";
import { currentOperatorAccess, currentOperatorCredential } from "../../../src/server/current-operator-access";
import { isolatedOperatorOrigin } from "../../../src/server/operator-passkey-config";

export const dynamic = "force-dynamic";

const stageLabels: Record<OrderPreparation["stage"], string> = {
  CREATED: "تم إنشاء الطلب",
  MERCHANT_ACCEPTED: "قبله التاجر",
  PREPARING: "قيد التجهيز",
  READY_FOR_DISPATCH: "جاهز للإرسال",
  READY_FOR_STORE_CAPTAIN: "جاهز لكابتن المتجر",
  READY_FOR_PICKUP: "جاهز للاستلام",
};

export default async function Page({ searchParams }: Readonly<{
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}>) {
  const access = await currentOperatorAccess();
  if (!access?.grants.includes("operations")) {
    return <WorkspaceUnavailable title="العمليات والطلبات" description="تتطلب قراءة الطلبات صلاحية العمليات الحالية." reason="access-unverified" />;
  }

  const query = await searchParams;
  const { orderId, storeId } = query;
  let snapshot: OrderPreparation | undefined;
  let notice = "";
  const orderLinkNeedsStore = isOrderId(orderId) && admitsRouteQuery(query, ["orderId"]);
  if (Object.keys(query).length !== 0 && !orderLinkNeedsStore) {
    if (!admitsRouteQuery(query, ["storeId", "orderId"]) || !isPublicId(storeId) || !isOrderId(orderId)) {
      notice = "أدخل معرّف المتجر ومعرّف الطلب الصحيحين.";
    } else {
      const origin = isolatedOperatorOrigin(process.env.OPERATOR_POLICY_DSH_ORIGIN);
      const bearer = await currentOperatorCredential();
      if (!bearer || !origin) {
        notice = "تعذّر تأكيد الجلسة أو الاتصال بخدمة الطلبات.";
      } else {
        try {
          snapshot = await readOrderPreparation(origin, bearer, storeId, orderId, AbortSignal.timeout(5000));
        } catch (error) {
          if (error instanceof DshPublicError && (error.status === 401 || error.status === 403)) {
            notice = "صلاحية قراءة الطلب غير متاحة في الجلسة الحالية.";
          } else if (error instanceof DshPublicError && error.status === 404) {
            notice = "لم يُعثر على الطلب في المتجر المحدد.";
          } else {
            notice = "تعذّرت قراءة مرحلة التجهيز من خدمة الطلبات.";
          }
        }
      }
    }
  }

  return <OrdersWorkspace>
    <form action="/operations" method="get" aria-label="قراءة مرحلة تجهيز الطلب"
      style={{ display: "flex", flexWrap: "wrap", alignItems: "end", gap: "0.75rem", marginBlock: "1rem" }}>
      <label style={{ display: "grid", gap: "0.25rem" }}>
        معرّف المتجر
        <input name="storeId" dir="ltr" required maxLength={64} defaultValue={isPublicId(storeId) ? storeId : ""} style={{ minHeight: 44 }} />
      </label>
      <label style={{ display: "grid", gap: "0.25rem" }}>
        معرّف الطلب
        <input name="orderId" dir="ltr" required maxLength={38} defaultValue={isOrderId(orderId) ? orderId : ""} style={{ minHeight: 44 }} />
      </label>
      <button type="submit" style={{ minHeight: 44 }}>قراءة مرحلة التجهيز</button>
    </form>
    {notice ? <p role="alert">{notice}</p> : null}
    {snapshot ? <section aria-label="مرحلة التجهيز المؤكدة">
      <h2>مرحلة التجهيز المؤكدة</h2>
      <p><code dir="ltr">{snapshot.orderId}</code> — {stageLabels[snapshot.stage]}</p>
    </section> : null}
  </OrdersWorkspace>;
}
