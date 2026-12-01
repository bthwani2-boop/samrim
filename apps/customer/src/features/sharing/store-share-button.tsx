import { getPublicOffer, getPublicStore, publicStorefrontOfferUrl, publicStorefrontUrl } from "@bthwani/dsh";
import { useMobileAppearance } from "@bthwani/tamagui-config/appearance";
import { useFocusEffect } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { AppState, Platform, Pressable, Share, Text, View } from "react-native";
import { createStorefrontShareAction, type StoreShareState } from "./store-share";

export default function StoreShareButton({ storeId, offerId, ownerOrigin }: Readonly<{
  storeId: string;
  offerId?: string;
  ownerOrigin: string;
}>) {
  const { theme } = useMobileAppearance();
  const [state, setState] = useState<StoreShareState>("idle");
  const action = useRef<ReturnType<typeof createStorefrontShareAction> | null>(null);
  const focused = useRef(false);
  const origin = process.env.EXPO_PUBLIC_BTHWANI_CUSTOMER_WEB_ORIGIN ??
    (Platform.OS === "web" && typeof window !== "undefined" ? window.location.origin : "");

  useFocusEffect(useCallback(() => {
    focused.current = true;
    return () => {
      focused.current = false;
      action.current?.conceal();
    };
  }, []));

  useEffect(() => {
    let interactive = AppState.currentState === "active";
    function visible() {
      return focused.current && (Platform.OS === "web"
        ? typeof document !== "undefined" && document.visibilityState === "visible" && document.hasFocus()
        : interactive && AppState.currentState === "active");
    }
    const current = createStorefrontShareAction({
      storeId, offerId, origin, visible,
      read: (id, signal) => offerId === undefined
        ? getPublicStore(ownerOrigin, id, signal)
        : getPublicOffer(ownerOrigin, id, offerId, signal),
      async handoff(url) {
        if (Platform.OS === "web") {
          if (typeof navigator === "undefined" || !navigator.clipboard) throw new Error("Clipboard unavailable");
          await navigator.clipboard.writeText(url);
          return "copied";
        }
        // Android's sharedAction does not prove delivery to another app/person.
        await Share.share({ message: url });
        return "complete";
      },
      publish: setState,
    });
    action.current = current;
    setState("idle");
    const hide = () => current.conceal();
    const visibility = () => { if (!visible()) hide(); };
    const subscriptions = Platform.OS === "web" ? [] : [
      AppState.addEventListener("change", status => {
        interactive = status === "active";
        if (!interactive) hide();
      }),
      ...(Platform.OS === "android" ? [
        AppState.addEventListener("blur", () => { interactive = false; hide(); }),
        AppState.addEventListener("focus", () => { interactive = true; }),
      ] : []),
    ];
    if (Platform.OS === "web") {
      window.addEventListener("blur", hide);
      document.addEventListener("visibilitychange", visibility);
    }
    return () => {
      current.stop();
      if (action.current === current) action.current = null;
      for (const subscription of subscriptions) subscription.remove();
      if (Platform.OS === "web") {
        window.removeEventListener("blur", hide);
        document.removeEventListener("visibilitychange", visibility);
      }
    };
  }, [storeId, offerId, ownerOrigin, origin]);

  const busy = state === "verifying" || state === "handoff";
  const validUrl = offerId === undefined ? publicStorefrontUrl(storeId, origin) : publicStorefrontOfferUrl(storeId, offerId, origin);
  const target = offerId === undefined ? "المتجر" : "العرض";
  const notice = state === "copied" ? ("تم نسخ رابط " + target + " المنشور.")
    : state === "verification-failed" ? ("تعذّر التحقق من نشر " + target + " لدى DSH. لم تتم مشاركة الرابط.")
      : state === "handoff-failed" ? "تعذّرت مشاركة الرابط. حاول مجددًا." : "";
  return <View style={{ gap: 6 }}>
    <Pressable testID={offerId === undefined ? "customer-share-store" : "customer-share-offer-" + offerId} accessibilityRole="button" accessibilityLabel={"مشاركة رابط " + target}
      accessibilityState={{ disabled: !validUrl || busy, busy }} disabled={!validUrl || busy}
      onPress={() => void action.current?.start()}
      style={{ minHeight: 44, padding: 12, borderWidth: 1, borderColor: theme.borderColor, borderRadius: 10 }}>
      <Text style={{ color: theme.interactiveText }}>{state === "verifying" ? "جارٍ التحقق من النشر…"
        : state === "handoff" ? "جارٍ فتح المشاركة…" : Platform.OS === "web" ? ("نسخ رابط " + target) : ("مشاركة " + target)}</Text>
    </Pressable>
    {!validUrl ? <Text style={{ color: theme.colorSecondary }}>رابط واجهة العميل غير مضبوط للمشاركة.</Text> : null}
    {notice ? <Text accessibilityLiveRegion="polite" style={{ color: theme.colorSecondary }}>{notice}</Text> : null}
  </View>;
}
