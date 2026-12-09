import { useMobileAppearance } from "@bthwani/expo-experience/appearance";
import { Link } from "expo-router";
import { useCallback, useRef, useState } from "react";
import { Pressable, ScrollView, Text } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import type { PrivatePresentationScope } from "../access/private-presentation-scope";
import { usePrivatePresentation } from "../access/use-private-presentation";
import { isCartDirectoryConfigured, readVerifiedCartDirectory, verifyCartDirectorySession } from "../cart/cart-directory-transport";
import { hiddenMultiStoreView, type MultiStoreView, openMultiStoreCheckout } from "./multi-store-checkout-controller";
import MultiStoreComposition from "./multi-store-composition";

const transport = { list: readVerifiedCartDirectory, verify: verifyCartDirectorySession };

/** Cart directory and saved checkout attempts under one canonical foreground entry. */
export default function MultiStoreCheckoutScreen() {
  const { theme } = useMobileAppearance();
  type Binding = { scope: PrivatePresentationScope; id: number; visit?: ReturnType<typeof openMultiStoreCheckout> };
  const [snapshot, setSnapshot] = useState<{ binding: Binding; view: MultiStoreView } | null>(null);
  const [revision, setRevision] = useState(0);
  const entry = useRef<Binding | null>(null);
  const entryId = useRef(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: manual retry requests a new canonical foreground entry after failed verification.
  usePrivatePresentation(useCallback(scope => {
    if (!isCartDirectoryConfigured()) return () => {};
    const binding: Binding = { scope, id: ++entryId.current };
    entry.current = binding;
    const visit = openMultiStoreCheckout(scope, transport, view => {
      if (entry.current === binding) setSnapshot({ binding, view });
    });
    if (entry.current === binding) binding.visit = visit;
    else visit.dispose();
    return () => {
      try { visit.dispose(); }
      finally {
        if (entry.current === binding) {
          entry.current = null;
          setSnapshot(null);
        }
      }
    };
  }, [revision]));
  const binding = snapshot?.binding;
  const { state, selected } = binding && entry.current === binding && binding.scope.isCurrent()
    ? snapshot.view : hiddenMultiStoreView;
  const visit = binding === entry.current ? binding?.visit : undefined;
  const pageScope = state.kind === "ready" ? visit?.pageScope(state) : undefined;
  const currentReady = () => entry.current === binding && pageScope?.isCurrent() === true;

  const button = { minHeight: 44, padding: 12, borderRadius: 10,
    backgroundColor: theme.actionSoft, justifyContent: "center" as const };
  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: theme.background }}>
      <ScrollView contentContainerStyle={{ gap: 16, padding: 20, maxWidth: 720, width: "100%", alignSelf: "center" }}>
        <Text accessibilityRole="header" style={{ color: theme.color, fontSize: 26, fontWeight: "700" }}>سلال التسوق المحفوظة</Text>
        <Text style={{ color: theme.colorSecondary }}>راجع سلة كل متجر على حدة.</Text>
        {!isCartDirectoryConfigured() ? (
          <Text testID="cart-directory-device-unavailable" accessibilityRole="alert" style={{ color: theme.color }}>
            عرض السلال المحفوظة غير متاح في إعداد هذا التطبيق على الجهاز الحالي.
          </Text>
        ) : state.kind === "ready" && currentReady() ? <>
          {state.page.carts.length === 0 ? <Text accessibilityLiveRegion="polite" style={{ color: theme.color }}>لا توجد سلال محفوظة في هذه الصفحة.</Text> : null}
          <MultiStoreComposition key={JSON.stringify([binding?.id, state.generation])} page={state.page} familyId={state.familyId} current={currentReady}
            selected={selected}
            onSelect={receipts => visit?.select(state, receipts)}
            admitExpiry={expiresAt => pageScope?.admitExpiry(expiresAt) === true}
            onSignedOut={() => visit?.signedOut(state)} />
          {state.page.nextCursor ? <Pressable accessibilityRole="button" onPress={() => visit?.next(state)} style={button}><Text style={{ color: theme.interactiveText }}>المزيد من السلال</Text></Pressable> : null}
          {state.after ? <Pressable accessibilityRole="button" onPress={() => visit?.restart(state)} style={button}><Text style={{ color: theme.interactiveText }}>العودة إلى البداية</Text></Pressable> : null}
        </> : state.kind === "signed-out" ? <Link href={{ pathname: "/login", params: { returnTo: "/multi-store-checkout" } }} style={{ color: theme.interactiveText }}>سجّل الدخول لعرض سلالك</Link>
          : state.kind === "unavailable" ? <>
            <Text accessibilityRole="alert" style={{ color: theme.color }}>تعذر التحقق من السلال.</Text>
            <Pressable accessibilityRole="button" onPress={() => visit?.retry(state, () => { if (entry.current === binding) setRevision(value => value + 1); })} style={button}><Text style={{ color: theme.interactiveText }}>إعادة المحاولة</Text></Pressable>
          </> : <Text accessibilityLiveRegion="polite" style={{ color: theme.colorSecondary }}>جارٍ التحقق من السلال.</Text>}
        <Text testID="checkout-confirmation-unavailable" style={{ color: theme.colorSecondary }}>تأكيد الطلب من عدة متاجر والدفع الموحّد غير متاحين حاليًا.</Text>
        <Link href="/stores" style={{ color: theme.interactiveText }}>متابعة تصفح المتاجر</Link>
      </ScrollView>
    </SafeAreaView>
  );
}
