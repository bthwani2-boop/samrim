import { useMobileAppearance } from "@bthwani/tamagui-config/appearance";
import * as Clipboard from "expo-clipboard";
import { useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import { Linking, Platform, Pressable, Share, Text, View } from "react-native";
import type { MerchantWorkspaceAccess } from "../access/entry-access";
import { merchantOwnerConfiguration } from "../access/owner-configuration";
import { createMerchantPublicLinkController, type SharingAction } from "./merchant-public-link-controller";
import { readMerchantPublicLink } from "./store-profile-transport";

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

export default function MerchantPublicLink({ access, actorId, storeId, published, offer }: Readonly<{
  access: MerchantWorkspaceAccess;
  actorId: string;
  storeId: string;
  published: boolean;
  offer?: Readonly<{ id: string; variantId: string }>;
}>) {
  const { theme } = useMobileAppearance();
  const origin = merchantOwnerConfiguration.customerWebOrigin;
  const dshOrigin = merchantOwnerConfiguration.dshOrigin ?? "";
  const native = Platform.OS === "android" || Platform.OS === "ios";
  const offerPresent = Boolean(offer), offerId = offer?.id ?? "", variantId = offer?.variantId ?? "";
  const target = offerPresent ? "العرض" : "المتجر";
  const controller = useMemo(() => createMerchantPublicLinkController({
    actorId, storeId, customerOrigin: origin, dshOrigin,
    ...(offerPresent ? { offer: { id: offerId, variantId } } : {}),
  }, published, native, readMerchantPublicLink, deliverPublicLink),
  [actorId, storeId, dshOrigin, offerPresent, offerId, variantId, published, native]);
  const visible = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getServerSnapshot);
  useLayoutEffect(() => controller.bindWorkspace(access), [controller, access]);
  if (!visible.foreground) return null;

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
        {visible.published ? `يتحقق بثواني من إتاحة ${target} للعامة وصلاحية حسابك قبل استخدام الرابط.` :
          `رابط ${target} العام غير متاح حاليًا.`}
      </Text>
      {visible.available ? (
        <>
          <Pressable accessibilityRole="button" accessibilityLabel={`فتح صفحة ${target} العامة`}
            accessibilityState={{ disabled: visible.busy, busy: visible.busy }}
            disabled={visible.busy} onPress={() => void controller.act(visible, "open")} style={button}>
            <Text style={{ color: theme.interactiveText }}>فتح صفحة {target} للعميل</Text>
          </Pressable>
          <Pressable accessibilityRole="button" accessibilityLabel={`نسخ رابط ${target} العام`}
            accessibilityState={{ disabled: visible.busy, busy: visible.busy }}
            disabled={visible.busy} onPress={() => void controller.act(visible, "copy")} style={button}>
            <Text style={{ color: theme.interactiveText }}>نسخ رابط {target}</Text>
          </Pressable>
          {native ? (
            <Pressable accessibilityRole="button" accessibilityLabel={`مشاركة رابط ${target} العام`}
              accessibilityState={{ disabled: visible.busy, busy: visible.busy }}
              disabled={visible.busy} onPress={() => void controller.act(visible, "share")} style={button}>
              <Text style={{ color: theme.interactiveText }}>مشاركة رابط {target}</Text>
            </Pressable>
          ) : null}
          {visible.busy ? <Text accessibilityLiveRegion="polite"
            style={{ color: theme.colorSecondary }}>جارٍ تجهيز الرابط…</Text> : null}
        </>
      ) : null}
      {visible.published && !visible.available ? (
        <Text accessibilityRole="alert" style={{ color: theme.warningText }}>
          رابط واجهة العميل غير مضبوط أو غير موثوق.
        </Text>
      ) : null}
      {visible.notice ? <Text accessibilityLiveRegion="polite" style={{ color: theme.color }}>{visible.notice}</Text> : null}
    </View>
  );
}
