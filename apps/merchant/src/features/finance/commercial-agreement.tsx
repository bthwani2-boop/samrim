import { DshPublicError, isPublicId } from "@bthwani/dsh";
import { identitySessionExpiryMilliseconds } from "@bthwani/identity";
import { useMobileAppearance } from "@bthwani/tamagui-config/appearance";
import { type CommercialAgreementReview, parseCommercialAgreementReview, readOwnedMerchantCommercialAgreementReview, WltReadError } from "@bthwani/wlt";
import { useLayoutEffect, useMemo, useState, useSyncExternalStore } from "react";
import { Platform, Pressable, Text, TextInput, View } from "react-native";
import MerchantCapabilityScreen from "../../components/merchant-capability-screen";
import { withNativeMerchantSession } from "../access/admission-transport";
import type { MerchantSession, MerchantWorkspaceAccess } from "../access/entry-access";
import { directMerchantAgreement, requestMerchantOwnerDocument, usesDirectMerchantSession } from "../access/merchant-owner-web.ts";
import { merchantNativeWltOrigin } from "../access/owner-configuration";
import { createCommercialAgreementController } from "./commercial-agreement-controller";
import { submitMerchantAgreementDecision } from "./commercial-agreement-decision";

/** WLT is the only agreement owner; use the current Merchant session and
 * never project a proposal as activation or as a financial grant. */
async function readMerchantCommercialAgreement(actorId: string, storeId: string, signal: AbortSignal, session?: MerchantSession): Promise<{ value: CommercialAgreementReview; expiresAt: number }> {
  if (!actorId || !isPublicId(storeId)) throw new WltReadError(400);
  const expiresAt = session && session.actorId === actorId && session.role === "merchant"
    ? identitySessionExpiryMilliseconds(session.sessionExpiresAt) : null;
  if (expiresAt === null || expiresAt <= Date.now()) throw new WltReadError(401);
  signal.throwIfAborted();
  if (Platform.OS !== "web") {
    const origin = merchantNativeWltOrigin;
    if (!origin) throw new WltReadError(503);
    const value = await withNativeMerchantSession(signal, bearer =>
      readOwnedMerchantCommercialAgreementReview(origin, bearer, storeId, signal), actorId);
    return { value, expiresAt };
  }
  if (usesDirectMerchantSession()) {
    return directMerchantAgreement(actorId, session).review(storeId, signal);
  }
  let document: Record<string, unknown>;
  try {
    ({ document } = await requestMerchantOwnerDocument({
      query: new URLSearchParams({ agreement: storeId }), actorId, method: "GET", signal, byteLimit: 8192,
    }));
  } catch (error) {
    signal.throwIfAborted();
    throw new WltReadError(error instanceof DshPublicError ? error.status || 503 : 503);
  }
  const agreement = document.agreement;
  if (Object.keys(document).length !== 1 || !agreement || typeof agreement !== "object" || Array.isArray(agreement) ||
    Object.keys(agreement).length !== 2 || !("actorId" in agreement) || agreement.actorId !== actorId || !("review" in agreement)) {
    throw new WltReadError(502);
  }
  signal.throwIfAborted();
  return { value: parseCommercialAgreementReview(agreement.review, storeId), expiresAt };
}

const stateLabels = {
  AWAITING_MERCHANT_CONSENT: "بانتظار موافقة التاجر",
  AWAITING_FINANCE_REVIEW: "بانتظار المراجعة المالية",
  DECLINED: "مرفوض من التاجر",
  FINANCE_REJECTED: "مرفوض ماليًا",
  REVIEW_APPROVED_PENDING_ACTIVATION: "مراجَع، بانتظار التفعيل",
} as const;
const modes = { BTHWANI_CAPTAIN: "كابتن بثواني", PARTNER_CAPTAIN: "كابتن المتجر", CUSTOMER_PICKUP: "استلام العميل" } as const;

function DecisionForm({ submit, status }: Readonly<{
  submit: (decision: "ACCEPTED" | "DECLINED", reason: string) => void;
  status?: "sending" | "uncertain" | "rejected" | "invalid" | undefined;
}>) {
  const { theme } = useMobileAppearance();
  const [reason, setReason] = useState("");
  const text = reason.trim();
  const disabled = status === "sending" || !text || Array.from(text).length > 300;
  return (
    <View style={{ gap: 8 }}>
      <Text style={{ color: theme.color }}>سبب القرار</Text>
      <TextInput accessibilityLabel="سبب القرار" value={reason} onChangeText={setReason}
        editable={status !== "sending"} maxLength={600}
        style={{ color: theme.color, minHeight: 56, padding: 8, textAlign: "right" }} />
      <View style={{ flexDirection: "row-reverse", flexWrap: "wrap", gap: 16 }}>
        {([ ["ACCEPTED", "الموافقة على هذا الإصدار"], ["DECLINED", "رفض هذا الإصدار"] ] as const).map(([decision, label]) => (
          <Pressable key={decision} accessibilityRole="button" disabled={disabled} accessibilityState={{ disabled }}
            onPress={() => submit(decision, text)} style={{ minHeight: 44, justifyContent: "center", opacity: disabled ? 0.55 : 1 }}>
            <Text style={{ color: theme.interactiveText }}>{label}</Text>
          </Pressable>
        ))}
      </View>
      {status === "sending" && <Text accessibilityLiveRegion="polite" style={{ color: theme.color }}>جارٍ إرسال القرار إلى WLT…</Text>}
      {status === "uncertain" && <Text accessibilityRole="alert" style={{ color: theme.warningText }}>تعذّر تأكيد النتيجة. تحقّق من أحدث حالة، أو أعد إرسال القرار نفسه بالسبب نفسه.</Text>}
      {status === "rejected" && <Text accessibilityRole="alert" style={{ color: theme.warningText }}>رفض WLT القرار. تحقّق من حالة المقترح وصلاحية المتجر.</Text>}
      {status === "invalid" && <Text accessibilityRole="alert" style={{ color: theme.warningText }}>أدخل سببًا صالحًا في 300 حرف أو أقل.</Text>}
    </View>
  );
}

function AgreementDetails({ access, actorId, storeId }: { access: MerchantWorkspaceAccess; actorId: string; storeId: string }) {
  const { theme } = useMobileAppearance();
  const controller = useMemo(() => createCommercialAgreementController(actorId, storeId, readMerchantCommercialAgreement,
    submitMerchantAgreementDecision), [actorId, storeId]);
  const view = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getServerSnapshot);
  useLayoutEffect(() => controller.bindWorkspace(access), [controller, access]);
  const proposal = view.state === "ready" ? view.review.proposal : null;
  if (view.state === "hidden") return <Text style={{ color: theme.colorSecondary }}>تُحجب بيانات الاتفاقية حتى التحقق من صلاحية الحساب والمتجر.</Text>;
  const line = (value: string) => <Text style={{ color: theme.color }}>{value}</Text>;
  return (
    <View style={{ gap: 10 }} testID="merchant-commercial-agreement">
      <Text accessibilityRole="header" style={{ color: theme.color, fontSize: 19, fontWeight: "700" }}>آخر مقترح للاتفاقية المالية</Text>
      {line("المقترح لا يعني اتفاقية نافذة أو رصيدًا مستحقًا.")}
      {view.state === "loading" ? line("جارٍ التحقق من WLT…") : view.state === "error" ?
        <Text accessibilityRole="alert" style={{ color: theme.warningText }}>تعذر التحقق من الاتفاقية أو صلاحية المتجر.</Text> :
        !proposal ? line("لا يوجد مقترح مسجل لهذا المتجر.") : (
          <View style={{ gap: 8 }}>
            {line("الإصدار: " + proposal.version)}
            {line("الحالة: " + stateLabels[proposal.reviewState])}
            {line("العلاقة: " + (proposal.storeRelation === "MARKETPLACE" ? "السوق" : "مباشر"))}
            {line(proposal.feeModel === "COMMISSION" ? "العمولة: " + proposal.commissionBasisPoints / 100 + "%" :
              "الاشتراك: " + proposal.subscriptionAmountYer + " ريال يمني / " + proposal.subscriptionPeriodDays + " يوم")}
            {line("التحصيل: " + (proposal.collector === "PLATFORM_MANAGED" ? "بثواني" : "المتجر"))}
            {line("التنفيذ: " + proposal.fulfillmentModes.map(mode => modes[mode]).join("، "))}
            {line("موعد النفاذ المقترح (UTC): " + proposal.proposedEffectiveAt)}
            {view.state === "ready" && proposal.reviewState === "AWAITING_MERCHANT_CONSENT" &&
              <DecisionForm key={proposal.operationId} status={view.decision}
                submit={(decision, reason) => { void controller.decide(view, decision, reason); }} />}
          </View>
        )}
      <Pressable accessibilityRole="button" disabled={view.state === "loading" || (view.state === "ready" && view.decision === "sending")} onPress={() => controller.refresh(view)}
        style={{ minHeight: 44, justifyContent: "center" }}>
        <Text style={{ color: theme.interactiveText }}>إعادة التحقق</Text>
      </Pressable>
    </View>
  );
}

export default function CommercialAgreement({ access, actorId = "", storeId = "" }: { access?: MerchantWorkspaceAccess; actorId?: string; storeId?: string } = {}) {
  if (!access || !actorId || !storeId) return <MerchantCapabilityScreen title="الاتفاقية المالية" message="اختر متجرًا من مساحة التاجر للتحقق من صلاحيتك." />;
  return <AgreementDetails key={JSON.stringify([actorId, access.getSnapshot().session?.familyId, storeId])} access={access} actorId={actorId} storeId={storeId} />;
}
