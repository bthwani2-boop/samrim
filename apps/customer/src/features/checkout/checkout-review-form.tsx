import { bindRouteForeground } from "@bthwani/device-readiness/route-foreground";
import {
  type CheckoutFulfillmentMode,
  type CheckoutSalesChannel,
  type CustomerAddress,
  type CustomerCheckoutReview,
  type CustomerCheckoutReviewInput,
  captureCustomerCheckoutReviewInput,
  DshPublicError,
  validCustomerCheckoutReviewInput,
} from "@bthwani/dsh";
import { useMobileAppearance } from "@bthwani/expo-experience/appearance";
import { identitySessionExpiryMilliseconds } from "@bthwani/identity";
import { Link, useFocusEffect } from "expo-router";
import { useCallback, useRef, useState } from "react";
import { AppState, Platform, Pressable, Text, View } from "react-native";
import { formatExactYer } from "../../components/format-exact-yer";
import { createPrivatePresentationScope, type PrivatePresentationScope } from "../access/private-presentation-scope";
import { verifyAddressSession } from "../addresses/address-transport";
import CheckoutIntentControl from "./checkout-intent-control";
import { type CheckoutReviewConflict, checkoutConflictRecovery } from "./checkout-review-read";
import { readCheckoutReview } from "./checkout-review-transport";
import DeliveryAddressReview from "./delivery-address-review";
import FulfillmentChoice from "./fulfillment-choice";
import RecipientForm from "./recipient-form";

type Recipient = { purpose: "SELF" | "OTHER"; name: string; phone: string; instructions: string };
type AddressSelection = Pick<CustomerAddress, "id" | "version">;
export type CheckoutInputDraft = Readonly<{
  recipient: Recipient;
  mode: CheckoutFulfillmentMode | null;
  salesChannel: CheckoutSalesChannel | null;
}>;
type ReviewState = { kind: "idle" } | { kind: "pending" } |
  { kind: "ready"; result: CustomerCheckoutReview; submitted: CustomerCheckoutReviewInput } | { kind: "failed"; message: string } |
  { kind: "conflict"; code: CheckoutReviewConflict };

const channels: readonly (readonly [CheckoutSalesChannel, string])[] = [
  ["DIRECT", "البيع الخاص المباشر"],
  ["MARKETPLACE", "سوق بثواني"],
];
function emptyDraft(): CheckoutInputDraft {
  return { recipient: { purpose: "SELF", name: "", phone: "", instructions: "" }, mode: null, salesChannel: null };
}
function channelName(channel: CheckoutSalesChannel): string {
  return channel === "DIRECT" ? "البيع الخاص المباشر" : "سوق بثواني";
}
function reviewInput(draft: CheckoutInputDraft, address: AddressSelection | null, cartVersion: number): CustomerCheckoutReviewInput | null {
  const { mode, salesChannel, recipient } = draft;
  if (!mode || !salesChannel) return null;
  const delivery = mode !== "CUSTOMER_PICKUP";
  const other = recipient.purpose === "OTHER";
  const instructions = recipient.instructions.trim();
  return {
    expectedCartVersion: cartVersion,
    salesChannel,
    recipientPurpose: recipient.purpose,
    fulfillmentMode: mode,
    ...(delivery && address ? { addressId: address.id, expectedAddressVersion: address.version } : {}),
    ...(other ? {
      recipientName: recipient.name.trim(), recipientPhone: recipient.phone.trim(),
      ...(delivery && instructions ? { deliveryInstructions: instructions } : {}),
    } : {}),
  };
}

export default function CheckoutReviewForm({ actorId, storeId, cartVersion, familyId, initialDraft, onDraftChange }: Readonly<{
  actorId: string; storeId: string; cartVersion: number; familyId: string | undefined;
  initialDraft?: CheckoutInputDraft | undefined;
  onDraftChange?: ((scope: string, draft: CheckoutInputDraft | null) => void) | undefined;
}>) {
  const { theme } = useMobileAppearance();
  // The parent keys this form by the exact owner/cart scope.
  const scope = JSON.stringify([actorId, familyId, storeId, cartVersion]);
  const [draft, setDraft] = useState<CheckoutInputDraft>(() => initialDraft
    ? { ...initialDraft, recipient: { ...initialDraft.recipient } } : emptyDraft());
  const [address, setAddress] = useState<AddressSelection | null>(null);
  const [state, setState] = useState<ReviewState>({ kind: "idle" });
  const [admitted, setAdmitted] = useState(false);
  const admission = useRef<PrivatePresentationScope | null>(null);
  const active = useRef<AbortController | null>(null);

  const cancelReview = useCallback(() => {
    const prior = active.current;
    active.current = null;
    prior?.abort();
    setState(previous => previous.kind === "conflict" ? previous : { kind: "idle" });
  }, []);
  const conceal = useCallback(() => {
    admission.current = null;
    cancelReview();
    setState({ kind: "idle" });
    setAddress(null);
    setAdmitted(false);
  }, [cancelReview]);
  const discard = useCallback(() => {
    conceal();
    setDraft(emptyDraft());
    onDraftChange?.(scope, null);
  }, [conceal, scope, onDraftChange]);

  // Reuse the cart presentation lifetime: all private review evidence has
  // one earliest deadline per foreground entry, including conflicts.
  useFocusEffect(useCallback(() => bindRouteForeground(Platform.OS, AppState, foreground => {
    const lifetime = createPrivatePresentationScope(foreground, entry => {
      const controller = new AbortController();
      let checking = false;
      async function verify() {
        if (!entry.isCurrent() || controller.signal.aborted || checking) return;
        checking = true;
        try {
          const session = await verifyAddressSession(controller.signal, actorId, familyId);
          if (controller.signal.aborted || !entry.isCurrent()) return;
          if (session.familyId !== familyId) { discard(); return; }
          const expiresAt = identitySessionExpiryMilliseconds(session.sessionExpiresAt);
          if (expiresAt === null || !entry.admitExpiry(expiresAt)) {
            conceal();
            return;
          }
          admission.current = entry;
          setAdmitted(true);
        } catch (failure) {
          if (controller.signal.aborted || !entry.isCurrent()) return;
          if (failure instanceof DshPublicError && [401, 403].includes(failure.status)) discard();
          else conceal();
        } finally {
          checking = false;
        }
      }
      void verify();
      const timer = setInterval(() => void verify(), 15000);
      return () => {
        controller.abort();
        clearInterval(timer);
        conceal();
      };
    });
    return { sync: lifetime.sync, hide: lifetime.hide, stop: lifetime.dispose };
  }), [actorId, familyId, conceal, discard]));

  const selectAddress = useCallback((next: AddressSelection | null) => {
    if (!admission.current?.isCurrent()) return;
    cancelReview();
    setAddress(next ? { id: next.id, version: next.version } : null);
  }, [cancelReview]);

  function changeDraft(next: CheckoutInputDraft) {
    if (!admission.current?.isCurrent()) return;
    cancelReview();
    setDraft(next);
    onDraftChange?.(scope, next);
  }
  function changeChannel(channel: CheckoutSalesChannel) {
    if (active.current || channel === draft.salesChannel) return;
    changeDraft({ ...draft, salesChannel: channel });
  }
  function changeMode(mode: CheckoutFulfillmentMode) {
    if (!admission.current?.isCurrent()) return;
    changeDraft({ ...draft, mode });
    if (mode === "CUSTOMER_PICKUP") setAddress(null);
  }

  const input = reviewInput(draft, address, cartVersion);
  const currentAdmission = admitted && admission.current?.isCurrent() === true;
  const valid = currentAdmission && state.kind !== "conflict" && input !== null && validCustomerCheckoutReviewInput(input);
  const busy = state.kind === "pending";
  async function submitReview() {
    const entry = admission.current;
    const submitted = captureCustomerCheckoutReviewInput(input);
    if (!entry?.isCurrent() || !valid || !submitted || active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setState({ kind: "pending" });
    try {
      const read = await readCheckoutReview(actorId, storeId, submitted, controller.signal, familyId);
      if (admission.current !== entry || !entry.isCurrent() || controller.signal.aborted || active.current !== controller) return;
      if ((read.kind === "ready" || read.kind === "conflict") && !entry.admitExpiry(read.expiresAt)) {
        conceal();
        return;
      }
      if (read.kind === "signed-out") {
        discard();
        setState({ kind: "failed", message: "انتهت جلسة العميل. أعد فتح المراجعة." });
      } else if (read.kind === "ready") {
        setState({ kind: "ready", result: read.review, submitted });
      } else if (read.kind === "conflict") {
        setState(read);
      } else {
        setState({ kind: "failed", message: "تعذّر التحقق من المراجعة لدى DSH. راجع السلة والعنوان وحاول مجددًا." });
      }
    } catch {
      if (admission.current === entry && entry.isCurrent() && !controller.signal.aborted && active.current === controller) {
        setState({ kind: "failed", message: "تعذّر التحقق من المراجعة. حاول مجددًا." });
      }
    } finally {
      if (active.current === controller) active.current = null;
    }
  }

  const error = state.kind === "failed" ? state.message : "";
  const result = state.kind === "ready" ? state.result : null;
  const pauseEnd = result?.storeSchedule.status === "PAUSED" && result.storeSchedule.pausedUntil
    ? new Date(`${result.storeSchedule.pausedUntil.slice(0, 19)}.000Z`).toLocaleString("ar-YE", {
      dateStyle: "medium", timeStyle: "medium",
    }) : undefined;
  if (!currentAdmission) return <Text style={{ color: theme.colorSecondary }}>{error || "جارٍ التحقق من جلسة العميل للمراجعة."}</Text>;

  if (state.kind === "conflict") {
    const recovery = checkoutConflictRecovery[state.code];
    function recover() {
      if (!admission.current?.isCurrent()) return;
      if (recovery.target === "channel") changeDraft({ ...draft, salesChannel: null });
      setAddress(null);
      setState({ kind: "idle" });
    }
    return (
      <View testID="checkout-review-conflict" style={{ gap: 8 }}>
        {admission.current ? <CheckoutIntentControl actorId={actorId} storeId={storeId} scope={admission.current} familyId={familyId} input={null} /> : null}
        <Text accessibilityRole="alert" style={{ color: theme.warningText }}>{recovery.message}</Text>
        {recovery.target === "cart" ? (
          <Link href={{ pathname: "/cart/[storeId]", params: { storeId } }}
            testID="checkout-recover-review" style={{ color: theme.interactiveText, padding: 12, minHeight: 44 }}>
            العودة إلى السلة وتحديثها
          </Link>
        ) : (
          <Pressable accessibilityRole="button" testID="checkout-recover-review"
            style={{ minHeight: 44, padding: 12, borderWidth: 1, borderColor: theme.borderColor, borderRadius: 8 }}
            onPress={recover}>
            <Text style={{ color: theme.interactiveText }}>{recovery.target === "address" ? "تحديث العناوين" : "إعادة اختيار القناة"}</Text>
          </Pressable>
        )}
      </View>
    );
  }

  return (
    <View testID="checkout-review-inputs" style={{ gap: 12 }}>
      <Text style={{ color: theme.color, fontWeight: "700" }}>قناة البيع المطلوبة للمراجعة</Text>
      <Text style={{ color: theme.colorSecondary }}>تتحقق DSH من أهلية القناة؛ اختيارها لا يفعّل البيع أو الدفع.</Text>
      {/* Selected buttons use the native Web press responder for Enter and Space;
          no custom radio widget or platform-specific keyboard engine. */}
      {channels.map(([channel, name]) => {
        const selected = draft.salesChannel === channel;
        return (
          <Pressable key={channel} testID={"checkout-sales-channel-" + channel}
            accessibilityRole="button" accessibilityLabel={name}
            accessibilityState={{ selected, disabled: busy }} disabled={busy}
            style={{ minHeight: 44, padding: 12, borderWidth: 1, borderColor: theme.borderColor,
              borderRadius: 8, backgroundColor: selected ? theme.actionSoft : theme.surface }}
            onPress={() => changeChannel(channel)}>
            <Text style={{ color: theme.color }}>{name}</Text>
          </Pressable>
        );
      })}
      <FulfillmentChoice value={draft.mode} onChange={changeMode} />
      {draft.mode && draft.mode !== "CUSTOMER_PICKUP"
        ? <DeliveryAddressReview actorId={actorId} storeId={storeId} familyId={familyId}
          onSelectionChange={selectAddress} showFeePreview={!result} /> : null}
      <RecipientForm value={draft.recipient} pickup={draft.mode === "CUSTOMER_PICKUP"}
        onChange={recipient => changeDraft({ ...draft, recipient: { ...recipient } })} />
      <Pressable testID="checkout-submit-review" accessibilityRole="button"
        accessibilityState={{ disabled: !valid || busy }} disabled={!valid || busy}
        style={{ minHeight: 44, padding: 12, borderWidth: 1, borderColor: theme.borderColor,
          borderRadius: 8, opacity: valid && !busy ? 1 : 0.5 }}
        onPress={() => void submitReview()}>
        <Text style={{ color: theme.interactiveText }}>{busy ? "جارٍ التحقق..." : "مراجعة البيانات لدى DSH"}</Text>
      </Pressable>
      {admission.current ? <CheckoutIntentControl actorId={actorId} storeId={storeId} scope={admission.current} familyId={familyId} input={state.kind === "ready" && valid ? state.submitted : null} /> : null}
      {error ? <Text accessibilityRole="alert" style={{ color: theme.warningText }}>{error}</Text> : null}
      {result ? (
        <View testID="checkout-owner-input-review" style={{ gap: 8 }}>
          <Text style={{ color: theme.color }}>مجموع البضائع المراجع: {formatExactYer(result.merchandise.merchandiseSubtotalYer)} ريال يمني</Text>
          <Text style={{ color: theme.colorSecondary }}>قناة البيع المراجعة: {channelName(result.salesChannel)}</Text>
          <Text style={{ color: theme.colorSecondary }}>تمت مراجعة صيغة بيانات المستلم والنسخة الحالية للسلة لدى DSH.</Text>
          {result.delivery ? <Text style={{ color: theme.colorSecondary }}>{result.delivery.status === "SERVICEABLE" ? "العنوان ضمن النطاق الجغرافي." : "العنوان خارج النطاق الجغرافي."}</Text> : null}
          {result.delivery && (result.distanceFeeEstimate
            ? <Text testID="checkout-distance-fee-estimate" style={{ color: theme.color }}>تقدير رسوم المسافة: {formatExactYer(result.distanceFeeEstimate.feeYer)} ريال يمني (غير قابل للدفع)</Text>
            : <Text testID="checkout-distance-fee-unavailable" style={{ color: theme.colorSecondary }}>تقدير رسوم المسافة غير متاح من DSH.</Text>)}
          <Text style={{ color: theme.colorSecondary }}>
            {result.storeSchedule.status === "OPEN_BY_SCHEDULE" ? "المتجر ضمن ساعات العمل، دون اعتماد طريقة التنفيذ."
              : result.storeSchedule.status === "PAUSED" ? (pauseEnd
                ? `الإيقاف المؤقت حتى ${pauseEnd} بتوقيت جهازك.`
                : "المتجر متوقف مؤقتًا.")
              : result.storeSchedule.status === "CLOSED_BY_SCHEDULE" ? "المتجر خارج ساعات العمل."
              : "لم تتوفر أدلة كافية على ساعات عمل المتجر."}
          </Text>
          <Text testID="checkout-city-fulfillment-policy"
            style={{ color: result.cityFulfillmentPolicy.status === "DENIED_BY_CITY_POLICY" ? theme.warningText : theme.colorSecondary }}>
            {result.cityFulfillmentPolicy.status === "ALLOWED_BY_CITY_POLICY" ? "سياسة المدينة تسمح بالطريقة المختارة."
              : result.cityFulfillmentPolicy.status === "DENIED_BY_CITY_POLICY" ? "سياسة المدينة تمنع الطريقة المختارة لهذا المتجر."
              : "لم تُضبط سياسة المدينة لطرق التنفيذ لهذا المتجر."}
          </Text>
          <Text accessibilityRole="alert" style={{ color: theme.warningText }}>لا يمكن تأكيد الطلب قبل اعتماد طريقة التنفيذ والرسوم وتخصيص الدفع.</Text>
        </View>
      ) : null}
    </View>
  );
}
