import { bindRouteForeground } from "@bthwani/device-readiness/route-foreground";
import { getPublicOffer, getPublicStore, publicStorefrontOfferUrl, publicStorefrontUrl } from "@bthwani/dsh";
import { useMobileAppearance } from "@bthwani/expo-experience/appearance";
import { useFocusEffect } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { AppState, Platform, Pressable, Share, Text, View } from "react-native";
import { customerOwnerConfiguration } from "../access/owner-configuration";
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
  const origin = customerOwnerConfiguration.customerWebOrigin ??
    (Platform.OS === "web" && typeof window !== "undefined" ? window.location.origin : "");

  useFocusEffect(useCallback(() => {
    focused.current = true;
    return () => {
      focused.current = false;
      action.current?.conceal();
    };
  }, []));

  // Keep the action for this mounted target, not just one focus entry:
  // an already dispatched native share/clipboard handoff is exclusive
  // until it settles, even if the route temporarily loses focus.
  useEffect(() => bindRouteForeground(Platform.OS, AppState, active => {
    const current = createStorefrontShareAction({
      storeId, offerId, origin,
      visible: () => focused.current && active(),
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
    return {
      // Sharing is always an explicit action, never an automatic foreground read.
      sync() {},
      hide: current.conceal,
      stop() {
        current.stop();
        if (action.current === current) action.current = null;
      },
    };
  }), [storeId, offerId, ownerOrigin, origin]);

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
