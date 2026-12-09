import type { OrderPreparation, OrderStageTarget } from "@bthwani/dsh";

export const stageLabels: Record<OrderPreparation["stage"], string> = {
  CREATED: "تم إنشاء الطلب",
  MERCHANT_ACCEPTED: "قبله التاجر",
  PREPARING: "قيد التجهيز",
  READY_FOR_DISPATCH: "جاهز للإرسال",
  READY_FOR_STORE_CAPTAIN: "جاهز لكابتن المتجر",
  READY_FOR_PICKUP: "جاهز للاستلام",
};

export function StageTargetSummary({ target }: Readonly<{ target: OrderStageTarget }>) {
  if (!("targetMinutes" in target)) return <p>لا يوجد وقت مستهدف معتمد لهذه المرحلة ونوع التنفيذ.</p>;
  return (
    <dl>
      <dt>الوقت المستهدف</dt>
      <dd>{target.targetMinutes} دقيقة</dd>
      <dt>وقت التنبيه</dt>
      <dd>{target.warningMinutes} دقيقة</dd>
      <dt>إصدار السياسة</dt>
      <dd>{target.version}</dd>
    </dl>
  );
}
