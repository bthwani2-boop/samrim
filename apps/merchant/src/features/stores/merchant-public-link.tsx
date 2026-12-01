import { useMobileAppearance } from "@bthwani/tamagui-config/appearance";
import * as Clipboard from "expo-clipboard";
import { useEffect, useRef, useState } from "react";
import { Linking, Platform, Pressable, Share, Text, View } from "react-native";

import { merchantPublicUrl } from "./merchant-public-link-proof";
import { readMerchantPublicLink } from "./store-profile-transport";

type SharingAction = "open" | "copy" | "share";
type SharingContext = {
  actorId: string;
  storeId: string;
  published: boolean;
  link: string | null;
  offer?: Readonly<{ id: string; variantId: string }> | undefined;
  native: boolean;
  active: boolean;
  request: AbortController | null;
};
type SharingView = { context: SharingContext | null; busy: boolean; notice: string };
const idle: SharingView = { context: null, busy: false, notice: "" };

// The OS owns its share sheet and clipboard. A handoff is not evidence that
// a recipient received a message. Both actions require the same live proof.
async function deliverPublicLink(action: SharingAction, link: string, target: string): Promise<string> {
  if (action === "open") {
    try {
      if (Platform.OS === "web") window.location.assign(link);
      else await Linking.openURL(link);
      return "";
    } catch {
      return `تعذّر فتح صفحة ${target}. أعد المحاولة.`;
    }
  }
  if (action === "share") {
    try {
      const result = await Share.share({ message: link });
      if (result.action === Share.sharedAction) return "تم تسليم الرابط إلى واجهة المشاركة.";
      if (result.action === Share.dismissedAction) return "";
    } catch {
      // Copy remains an explicit user action, never an automatic fallback.
    }
    return "تعذّرت المشاركة. يمكنك نسخ الرابط.";
  }
  try {
    if (await Clipboard.setStringAsync(link) === true) return `تم نسخ رابط ${target}.`;
  } catch {
    // The native clipboard may be unavailable.
  }
  return "تعذّر نسخ الرابط إلى الحافظة. أعد المحاولة.";
}

export default function MerchantPublicLink({ actorId, storeId, published, offer }: Readonly<{
  actorId: string;
  storeId: string;
  published: boolean;
  offer?: Readonly<{ id: string; variantId: string }>;
}>) {
  const { theme } = useMobileAppearance();
  const origin = process.env.EXPO_PUBLIC_BTHWANI_CUSTOMER_WEB_ORIGIN;
  const link = merchantPublicUrl({ storeId, customerOrigin: origin, offer });
  const target = offer ? "العرض" : "المتجر";
  const native = Platform.OS === "android" || Platform.OS === "ios";
  const [view, setView] = useState<SharingView>(idle);
  const latest = useRef<SharingContext | null>(null);
  if (!latest.current || latest.current.actorId !== actorId ||
      latest.current.storeId !== storeId || latest.current.published !== published ||
      latest.current.link !== link || latest.current.native !== native ||
      latest.current.offer?.id !== offer?.id || latest.current.offer?.variantId !== offer?.variantId) {
    latest.current = { actorId, storeId, published, link, offer, native, active: false, request: null };
  }
  const context = latest.current;
  const visible = view.context === context ? view : idle;

  useEffect(() => {
    context.active = true;
    return () => {
      context.active = false;
      context.request?.abort();
      context.request = null;
    };
  }, [context]);

  async function act(action: SharingAction) {
    if (!context.active || latest.current !== context || context.request ||
        !context.published || !context.actorId || !context.link ||
        (action === "share" && !context.native)) return;
    const request = new AbortController();
    context.request = request;
    const currentRequest = () => context.active && latest.current === context &&
      context.request === request && !request.signal.aborted;
    setView({ context, busy: true, notice: "" });
    let notice = "";
    try {
      const verifiedLink = await readMerchantPublicLink({
        actorId: context.actorId, storeId: context.storeId,
        customerOrigin: origin, offer: context.offer,
        dshOrigin: process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_DSH_ORIGIN ?? "",
      }, request.signal);
      if (!currentRequest()) return;
      if (verifiedLink !== context.link) throw new Error("Unexpected public link");
      notice = await deliverPublicLink(action, verifiedLink, target);
    } catch {
      notice = `تعذّر تأكيد إتاحة ${target} للعامة وصلاحية حسابك لدى DSH.`;
    } finally {
      if (currentRequest()) {
        context.request = null;
        setView({ context, busy: false, notice });
      }
    }
  }

  const button = {
    minHeight: 44, padding: 12, borderRadius: 10, borderWidth: 1,
    borderColor: theme.borderColor, opacity: visible.busy ? 0.5 : 1,
  };
  return (
    <View testID={offer ? "merchant-public-offer-link" : "merchant-public-storefront-link"} style={{
      gap: 10, padding: 14, backgroundColor: theme.surface,
      borderColor: theme.borderColor, borderWidth: 1, borderRadius: 12,
    }}>
      <Text style={{ color: theme.color, fontWeight: "700" }}>رابط {target} للعميل</Text>
      <Text style={{ color: theme.colorSecondary }}>
        {published ? `يتحقق بثواني من إتاحة ${target} للعامة وصلاحية حسابك قبل استخدام الرابط.` :
          `رابط ${target} العام غير متاح حاليًا.`}
      </Text>
      {published && actorId && link ? (
        <>
          <Pressable accessibilityRole="button" accessibilityLabel={`فتح صفحة ${target} العامة`}
            accessibilityState={{ disabled: visible.busy, busy: visible.busy }}
            disabled={visible.busy} onPress={() => void act("open")} style={button}>
            <Text style={{ color: theme.interactiveText }}>فتح صفحة {target} للعميل</Text>
          </Pressable>
          <Pressable accessibilityRole="button" accessibilityLabel={`نسخ رابط ${target} العام`}
            accessibilityState={{ disabled: visible.busy, busy: visible.busy }}
            disabled={visible.busy} onPress={() => void act("copy")} style={button}>
            <Text style={{ color: theme.interactiveText }}>نسخ رابط {target}</Text>
          </Pressable>
          {native ? (
            <Pressable accessibilityRole="button" accessibilityLabel={`مشاركة رابط ${target} العام`}
              accessibilityState={{ disabled: visible.busy, busy: visible.busy }}
              disabled={visible.busy} onPress={() => void act("share")} style={button}>
              <Text style={{ color: theme.interactiveText }}>مشاركة رابط {target}</Text>
            </Pressable>
          ) : null}
          {visible.busy ? <Text accessibilityLiveRegion="polite"
            style={{ color: theme.colorSecondary }}>جارٍ تجهيز الرابط…</Text> : null}
        </>
      ) : null}
      {published && !link ? (
        <Text accessibilityRole="alert" style={{ color: theme.warningText }}>
          رابط واجهة العميل غير مضبوط أو غير موثوق.
        </Text>
      ) : null}
      {visible.notice ? <Text accessibilityLiveRegion="polite" style={{ color: theme.color }}>{visible.notice}</Text> : null}
    </View>
  );
}
