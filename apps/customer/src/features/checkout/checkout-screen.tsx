import { isPublicId } from "@bthwani/dsh";
import { useMobileAppearance } from "@bthwani/expo-experience/appearance";
import { createIdentityExpiryClock } from "@bthwani/identity";
import { Link, useLocalSearchParams } from "expo-router";
import { useCallback, useRef, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { formatExactYer } from "../../components/format-exact-yer";
import type { PrivatePresentationScope } from "../access/private-presentation-scope";
import { usePrivatePresentation } from "../access/use-private-presentation";
import type { CartReadState, MerchandiseEstimateReadState } from "../cart/cart-operations";
import { matchCartMerchandiseLines, previewLineSubtotalYer, summarizeCartPreview } from "../cart/cart-preview";
import { readVerifiedCart, readVerifiedCartMerchandiseEstimate } from "../cart/cart-transport";
import { readVerifiedWallet } from "../wallet/wallet-read";
import { alignCheckoutFunding, type CheckoutFundingState } from "./checkout-funding";
import CheckoutIntentControl from "./checkout-intent-control";
import CheckoutReviewForm, { type CheckoutInputDraft } from "./checkout-review-form";
import DeliveryAddressReview from "./delivery-address-review";


type CurrentCart = Readonly<{ scope: PrivatePresentationScope; storeId: string; view: CartReadState }>;
type CurrentFunding = Readonly<{ scope: PrivatePresentationScope; storeId: string; actorId: string; proof: CheckoutFundingState }>;
type CurrentMerchandise = Readonly<{ scope: PrivatePresentationScope; storeId: string; actorId: string; cartVersion: number; read: MerchandiseEstimateReadState }>;

/**
 * Read-only review of the current DSH-owned Store Cart.
 * This is not a quote, checkout confirmation, inventory reservation or payment.
 * Revisit this screen to re-read current Store Offer prices.
 */
export default function CheckoutScreen() {
  const { theme } = useMobileAppearance();
  const { storeId: param } = useLocalSearchParams<{ storeId?: string }>();
  const storeId = isPublicId(param) ? param : "";
  const [result, setResult] = useState<CurrentCart | null>(null);
  const [funding, setFunding] = useState<CurrentFunding | null>(null);
  const [merchandise, setMerchandise] = useState<CurrentMerchandise | null>(null);
  const [retry, setRetry] = useState(0);
  const generation = useRef(0);
  const displayScope = useRef<PrivatePresentationScope | null>(null);
  // Only unsubmitted input, never an authorization, quote or payment proof.
  const draftCache = useRef<{ scope: string; storeId: string; active: boolean; draft?: CheckoutInputDraft } | null>(null);
  const rememberDraft = useCallback((scope: string, draft: CheckoutInputDraft | null) => {
    const current = draftCache.current;
    if (current?.active && current.scope === scope) {
      draftCache.current = { scope, storeId: current.storeId, active: true, ...(draft ? { draft } : {}) };
    }
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: retry deliberately refreshes the same DSH Store review.
  usePrivatePresentation(useCallback(scope => {
    displayScope.current = scope;
    const epoch = ++generation.current;
    if (draftCache.current?.storeId !== storeId) draftCache.current = null;
    else if (draftCache.current) draftCache.current.active = false;
    const controller = new AbortController();
    setResult(null);
    setFunding(null);
    setMerchandise(null);
    if (storeId) {
      void readVerifiedCart(storeId, controller.signal).then(view => {
        if (controller.signal.aborted || generation.current !== epoch ||
            (view.kind === "ready" && !scope.admitExpiry(view.expiresAt))) return;
        if (view.kind === "signed-out") draftCache.current = null;
        if (view.kind === "ready") {
          const scope = JSON.stringify([view.cart.actorId, view.familyId, view.cart.storeId, view.cart.version]);
          if (view.pending || view.cart.storeId !== storeId || !view.cart.lines.length || !view.cart.lines.every(line => line.previewAvailable)) {
            draftCache.current = null;
          } else {
            const draft = draftCache.current?.scope === scope ? draftCache.current.draft : undefined;
            draftCache.current = { scope, storeId, active: true, ...(draft ? { draft } : {}) };
          }
        }
        setResult({ scope, storeId, view });
        if (view.kind !== "ready" || view.pending) return;
        const actorId = view.cart.actorId;
        const cartVersion = view.cart.version;
        // This is the DSH-owned, version-bound merchandise read, not a
        // payable quote. A late response cannot survive focus/account changes.
        void readVerifiedCartMerchandiseEstimate(storeId, cartVersion, actorId, controller.signal, view.familyId)
          .then(read => {
            if (controller.signal.aborted || generation.current !== epoch) return;
            if (read.kind === "signed-out") {
              controller.abort();
              draftCache.current = null;
              setResult({ scope, storeId, view: { kind: "signed-out" } });
              setFunding(null);
              setMerchandise(null);
              return;
            }
            const valid = read.kind !== "ready" ||
              (read.estimate.actorId === actorId && read.estimate.storeId === storeId &&
                read.estimate.cartVersion === cartVersion && read.estimate.checkoutReady === false);
            if (read.kind === "ready" && valid && !scope.admitExpiry(read.expiresAt)) return;
            setMerchandise({ scope, storeId, actorId, cartVersion,
              read: valid ? read : { kind: "unavailable" } });
          }).catch(() => {
            if (!controller.signal.aborted && generation.current === epoch) {
              setMerchandise({ scope, storeId, actorId, cartVersion, read: { kind: "unavailable" } });
            }
          });
        // WLT must independently verify this exact Customer before any
        // wallet balance appears alongside the DSH Cart. No financial write.
        const fundingNow = createIdentityExpiryClock();
        void readVerifiedWallet(controller.signal, actorId, view.familyId).then(evidence => {
          if (controller.signal.aborted || generation.current !== epoch) return;
          const proof = alignCheckoutFunding(actorId, view.familyId, evidence, fundingNow());
          if (proof.kind === "signed-out") {
            controller.abort();
            draftCache.current = null;
            setResult({ scope, storeId, view: { kind: "signed-out" } });
            setFunding(null);
            setMerchandise(null);
            return;
          }
          if (proof.kind === "ready" && !scope.admitExpiry(proof.expiresAt)) return;
          setFunding({ scope, storeId, actorId, proof });
        }).catch(() => {
          if (!controller.signal.aborted && generation.current === epoch) {
            setFunding({ scope, storeId, actorId, proof: { kind: "unavailable" } });
          }
        });
      }).catch(() => {
        if (!controller.signal.aborted && generation.current === epoch) {
          setResult({ scope, storeId, view: { kind: "unavailable" } });
        }
      });
    }
    return () => {
      displayScope.current = null;
      controller.abort();
      generation.current++;
      if (draftCache.current) draftCache.current.active = false;
      setResult(null);
      setFunding(null);
      setMerchandise(null);
    };
  }, [storeId, retry]));

  // Never render an old Store's result while a new Store/account is loading.
  // readVerifiedCart independently verifies Identity before and after each DSH read.
  const view = result && result.scope === displayScope.current && result.storeId === storeId ? result.view : null;
  const cart = view?.kind === "ready" && view.cart.storeId === storeId && displayScope.current?.isCurrent() ? view.cart : null;
  const familyId = view?.kind === "ready" ? view.familyId : undefined;
  const pending = view?.kind === "ready" && cart ? view.pending : undefined;
  const preview = cart ? summarizeCartPreview(cart.lines) : null;
  const currentFunding = cart && funding && funding.scope === displayScope.current && funding.storeId === storeId && funding.actorId === cart.actorId
    ? funding.proof : null;
  const currentMerchandise = cart && merchandise && merchandise.scope === displayScope.current && merchandise.storeId === storeId &&
    merchandise.actorId === cart.actorId && merchandise.cartVersion === cart.version
    ? merchandise.read : null;
  const ownerMerchandise = currentMerchandise?.kind === "ready" ? currentMerchandise.estimate : null;
  const ownerLines = cart && ownerMerchandise ? matchCartMerchandiseLines(cart, ownerMerchandise) : null;
  const merchandiseUnavailable = currentMerchandise?.kind === "unavailable" || (ownerMerchandise !== null && !ownerLines);
  const action = {
    minHeight: 44, justifyContent: "center" as const,
    paddingHorizontal: 16, paddingVertical: 10,
    borderWidth: 1, borderColor: theme.borderColor, borderRadius: 10,
  };
  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: theme.background }}>
      <ScrollView contentContainerStyle={{
        padding: 20, gap: 16, maxWidth: 720, width: "100%", alignSelf: "center",
      }}>
        <Text accessibilityRole="header" style={{ color: theme.color, fontSize: 26, fontWeight: "700" }}>
          مراجعة السلة قبل الطلب
        </Text>
        <Text style={{ color: theme.colorSecondary, lineHeight: 26 }}>
          تعرض هذه الصفحة بيانات السلة والأسعار الحالية المقروءة من DSH للمتجر المحدد.
          المبالغ تقديرية للبنود فقط ولا تشمل التوصيل أو الخصومات أو الرسوم أو الحجز.
        </Text>
        {!storeId ? (
          <Text accessibilityRole="alert" style={{ color: theme.warningText }}>
            حدد متجرًا صحيحًا من سلة التسوق لعرض مراجعة الطلب.
          </Text>
        ) : !view ? (
          <Text accessibilityLiveRegion="polite" style={{ color: theme.color }}>
            جارٍ قراءة سلتك الحالية من DSH...
          </Text>
        ) : view.kind === "signed-out" ? (
          <View style={{ gap: 12 }}>
            <Text accessibilityRole="alert" style={{ color: theme.warningText }}>
              سجل الدخول بحساب العميل لعرض السلة الخاصة بك.
            </Text>
            <Link href={{ pathname: "/login", params: { returnTo: "/checkout", storeId } }} style={{ color: theme.interactiveText }}>تسجيل الدخول لمتابعة المراجعة</Link>
          </View>
        ) : view.kind === "unavailable" || !cart ? (
          <Text accessibilityRole="alert" style={{ color: theme.warningText }}>
            تعذر التحقق من السلة لدى Identity أو DSH. لا توجد أسعار معتمدة حاليًا.
          </Text>
        ) : pending ? (
          <Text accessibilityRole="alert" style={{ color: theme.warningText }}>تحقق من نتيجة آخر تعديل في سلة المتجر قبل متابعة مراجعة الطلب.</Text>
        ) : cart.lines.length === 0 ? (
          <Text accessibilityLiveRegion="polite" style={{ color: theme.color }}>
            السلة فارغة؛ أضف عروضًا من صفحة المتجر أولًا.
          </Text>
        ) : (
          <View testID="checkout-cart-review" style={{ gap: 12 }}>
            <Text style={{ color: theme.colorSecondary }}>
              رقم نسخة السلة لدى DSH: {cart.version}
            </Text>
            {cart.lines.map(line => {
              const priced = ownerLines?.get(line.offerId);
              return <View key={line.offerId} style={{
                backgroundColor: theme.surface, padding: 14, gap: 8,
                borderRadius: 12, borderWidth: 1, borderColor: theme.borderColor,
              }}>
                <Text style={{ color: theme.color, fontWeight: "700" }}>{line.name}</Text>
                <Text style={{ color: theme.colorSecondary }}>
                  الكمية: {line.quantity} — {priced ? "سعر الوحدة في تقدير DSH:" : "سعر الوحدة في معاينة السلة:"}
                  {" "}{formatExactYer(priced?.unitYer ?? line.previewUnitYer)} ريال يمني
                </Text>
                <Text style={{ color: theme.colorSecondary }}>
                  إجمالي البند:
                  {" "}{formatExactYer(priced?.lineTotalYer ?? previewLineSubtotalYer(line))} ريال يمني
                </Text>
                {priced && priced.unitYer !== line.previewUnitYer ? (
                  <Text accessibilityRole="alert" style={{ color: theme.warningText }}>
                    تغيّر سعر الوحدة. كان {formatExactYer(line.previewUnitYer)} ريال يمني في معاينة السلة.
                  </Text>
                ) : null}
                {!priced && !line.previewAvailable ? (
                  <Text accessibilityRole="alert" style={{ color: theme.dangerText }}>
                    هذا العرض غير متاح للطلب حاليًا. راجع السلة.
                  </Text>
                ) : null}
              </View>;
            })}
            <View testID="checkout-wlt-balance-review" style={{
              padding: 16, gap: 8, borderRadius: 12,
              backgroundColor: theme.surface, borderWidth: 1, borderColor: theme.borderColor,
            }}>
              <Text style={{ color: theme.color, fontWeight: "700" }}>رصيد المحفظة للمراجعة فقط</Text>
              <Text accessibilityLiveRegion="polite" style={{ color: theme.colorSecondary }}>
                {currentFunding?.kind === "ready"
                  ? `الرصيد التجريبي المتاح بعد الحجوزات: ${formatExactYer(currentFunding.balance.availableYer)} ريال يمني.`
                  : currentFunding?.kind === "unavailable"
                    ? "تعذّر التحقق من رصيد المحفظة؛ لا يمكن الاعتماد عليه."
                    : "جارٍ التحقق من رصيد هذا الحساب لدى WLT."}
              </Text>
              <Text style={{ color: theme.colorSecondary }}>
                الرصيد المعروض ليس حجزًا أو تخصيصًا لهذا الطلب؛ الدفع وتأكيد الطلب غير متاحين.
              </Text>
            </View>
            {preview && !ownerLines ? (
              <View testID="checkout-preview-subtotal" style={{
                padding: 16, gap: 8, borderRadius: 12,
                backgroundColor: theme.surface, borderWidth: 1, borderColor: theme.borderColor,
              }}>
                <Text style={{ color: theme.color, fontWeight: "700" }}>
                  مجموع البنود المتاحة المعروض:
                  {" "}{formatExactYer(preview.availableSubtotalYer)} ريال يمني
                </Text>
                {preview.unavailableLines > 0 ? (
                  <Text accessibilityRole="alert" style={{ color: theme.dangerText }}>
                    بنود غير متاحة: {preview.unavailableLines}. لا يمكن اعتماد الطلب.
                  </Text>
                ) : null}
              </View>
            ) : null}
            <View testID="checkout-dsh-merchandise-estimate" style={{
              padding: 16, gap: 8, borderRadius: 12,
              backgroundColor: theme.surface, borderWidth: 1, borderColor: theme.borderColor,
            }}>
              <Text style={{ color: theme.color, fontWeight: "700" }}>
                تقدير البضائع لدى DSH للنسخة الحالية
              </Text>
              {ownerMerchandise && ownerLines ? (
                <Text testID="checkout-owner-merchandise-subtotal" style={{ color: theme.color }}>
                  مجموع البضائع المتحقق من DSH:{" "}
                  {formatExactYer(ownerMerchandise.merchandiseSubtotalYer)} ريال يمني
                </Text>
              ) : (
                <Text accessibilityRole={merchandiseUnavailable ? "alert" : undefined}
                  style={{ color: theme.colorSecondary }}>
                  {merchandiseUnavailable
                    ? "تعذّر التحقق من تقدير البضائع؛ راجع السلة وحاول التحديث."
                    : "جارٍ التحقق من تقدير البضائع لدى DSH."}
                </Text>
              )}
              <Text style={{ color: theme.colorSecondary }}>
                التقدير للبضائع فقط ولا يشمل التوصيل أو الرسوم أو الدفع أو حجز المخزون،
                ولا يتيح تأكيد الطلب.
              </Text>
            </View>
          </View>
        )}
        {storeId && (view?.kind === "unavailable" || currentFunding?.kind === "unavailable" ||
          merchandiseUnavailable) ? (
          <Pressable accessibilityRole="button" style={{ ...action, alignSelf: "flex-start" }}
            onPress={() => setRetry(value => value + 1)}>
            <Text style={{ color: theme.interactiveText }}>إعادة المحاولة</Text>
          </Pressable>
        ) : null}
        {storeId ? (
          <Link href={{ pathname: "/cart/[storeId]", params: { storeId } }}
            style={{ color: theme.interactiveText }}>
            العودة إلى سلة المتجر
          </Link>
        ) : null}
        <View style={{
          padding: 16, gap: 8, borderRadius: 12,
          borderWidth: 1, borderColor: theme.borderColor, backgroundColor: theme.surface,
        }}>
          <Text accessibilityRole="alert" testID="checkout-confirmation-unavailable"
            style={{ color: theme.warningText, fontWeight: "700", fontSize: 17 }}>
            تأكيد الطلب والدفع غير متاحين
          </Text>
          <View style={{ gap: 10 }}>
            {cart && !pending && cart.lines.length > 0 && cart.lines.every(line => line.previewAvailable) ? (
              <CheckoutReviewForm key={JSON.stringify([cart.actorId, familyId, storeId, cart.version])}
                actorId={cart.actorId} storeId={storeId} cartVersion={cart.version} familyId={familyId}
                initialDraft={draftCache.current?.scope === JSON.stringify([cart.actorId, familyId, storeId, cart.version]) ? draftCache.current.draft : undefined}
                onDraftChange={rememberDraft} />
            ) : (
              <>
                {cart && displayScope.current ? <CheckoutIntentControl key={JSON.stringify([cart.actorId, familyId, storeId])} actorId={cart.actorId} storeId={storeId} scope={displayScope.current} familyId={familyId} input={null} /> : null}
                {cart && cart.lines.length > 0 ? <DeliveryAddressReview key={JSON.stringify([cart.actorId, familyId, storeId, cart.version])} actorId={cart.actorId} storeId={storeId} familyId={familyId} /> : null}
                <Text style={{ color: theme.colorSecondary, lineHeight: 24 }}>المستلم: لم تصدر بعد موافقة DSH على بيانات المستلم.</Text>
                <Text style={{ color: theme.colorSecondary, lineHeight: 24 }}>طريقة الاستلام أو التوصيل: لم تعتمد DSH أهلية أي طريقة لهذا الطلب.</Text>
              </>
            )}
            <Text style={{ color: theme.colorSecondary, lineHeight: 24 }}>الدفع: لم يصدر تخصيص مالي معتمد من WLT لهذا الطلب.</Text>
          </View>
          <Text style={{ color: theme.color, lineHeight: 26 }}>
            يلزم تسعير ومدة صلاحية عرض موثقان من DSH، والتحقق من العنوان وطريقة
            التوصيل، وتخصيص الدفع لدى WLT، قبل السماح بتأكيد أي طلب.
            هذه المراجعة لا تنشئ طلبًا ولا تخصم رصيدًا أو تحجز مخزونًا.
          </Text>
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}
