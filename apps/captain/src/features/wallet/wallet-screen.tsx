import { bindNativeDeviceFocus } from "@bthwani/device-readiness/route-foreground";
import type { CaptainStanding } from "@bthwani/dsh";
import { useMobileAppearance } from "@bthwani/tamagui-config/appearance";
import { useFocusEffect } from "expo-router";
import { useCallback, useState, useSyncExternalStore } from "react";
import { AppState, Platform, Pressable, ScrollView, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { captainIdentityOrigin, withVerifiedCaptainOwner } from "../access/admission-transport";
import { useCaptainWorkspace } from "../access/protected-route";
import { createCaptainWalletAccess, readCaptainWallet } from "./wallet-access";

function CaptainFunding({ standing }: Readonly<{ standing: CaptainStanding }>) {
  const { theme } = useMobileAppearance();
  const [owner] = useState(() => createCaptainWalletAccess(standing, (expected, signal) =>
    readCaptainWallet(expected, signal, {
      platform: Platform.OS,
      development: __DEV__,
      identityOrigin: captainIdentityOrigin ?? undefined,
      wltOrigin: process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_WLT_ORIGIN,
    }, withVerifiedCaptainOwner)));
  const view = useSyncExternalStore(owner.subscribe, owner.getSnapshot, owner.getServerSnapshot);
  useFocusEffect(useCallback(() => bindNativeDeviceFocus(Platform.OS, AppState, owner), [owner]));

  return (
    <View style={{ padding: 18, gap: 12, borderWidth: 1, borderColor: theme.borderColor,
      borderRadius: 14, backgroundColor: theme.surface }}>
      <Text accessibilityRole="header" style={{ color: theme.color, fontSize: 20, fontWeight: "700" }}>
        التمويل الشخصي المسجّل
      </Text>
      {view.kind === "checking" ? (
        <Text testID="captain-funding-checking" accessibilityLiveRegion="polite" style={{ color: theme.colorSecondary }}>
          جارٍ التحقق من التمويل الشخصي لدى WLT…
        </Text>
      ) : view.kind === "ready" ? (
        <Text testID="captain-personal-funding" accessibilityLiveRegion="polite"
          style={{ color: theme.color, fontSize: 24, fontWeight: "700" }}>
          {view.balance.postedPersonalFundingYer} ريال يمني
        </Text>
      ) : (
        <Text testID="captain-funding-unavailable" accessibilityRole="alert" style={{ color: theme.warningText }}>
          تعذّر التحقق من التمويل الشخصي. لا يمكن عرض رصيد غير مؤكد.
        </Text>
      )}
      {view.kind === "ready" && view.refreshing ? (
        <Text testID="captain-funding-refreshing" accessibilityLiveRegion="polite" style={{ color: theme.colorSecondary }}>
          آخر رصيد مؤكد؛ جارٍ التحقق من الرصيد الحالي.
        </Text>
      ) : null}
      {view.kind !== "checking" ? (
        <Pressable accessibilityRole="button" testID="captain-funding-refresh"
          disabled={view.kind === "ready" && view.refreshing}
          accessibilityState={{ disabled: view.kind === "ready" && view.refreshing, busy: view.kind === "ready" && view.refreshing }}
          onPress={() => owner.refresh(view)}
          style={{ minHeight: 48, justifyContent: "center", borderWidth: 1,
            borderColor: theme.borderColor, borderRadius: 10, paddingHorizontal: 12 }}>
          <Text style={{ color: theme.interactiveText, fontWeight: "600" }}>تحديث التمويل الشخصي</Text>
        </Pressable>
      ) : null}
      <Text style={{ color: theme.colorSecondary, lineHeight: 26 }}>
        هذا التمويل ليس رصيدًا متاحًا لقبول الطلبات النقدية، ولا يمثل أرباحًا أو مبالغ قابلة للسحب.
      </Text>
    </View>
  );
}

export default function CaptainWalletScreen() {
  const { theme } = useMobileAppearance();
  const workspace = useCaptainWorkspace();
  if (!workspace || workspace.standing.actorId !== workspace.session.actorId) return null;
  const standing = workspace.standing;
  return (
    <SafeAreaView edges={["top", "left", "right"]} style={{ flex: 1, backgroundColor: theme.background }}>
      <ScrollView contentContainerStyle={{ padding: 20, gap: 16, maxWidth: 760, width: "100%", alignSelf: "center" }}>
        <Text accessibilityRole="header" style={{ color: theme.color, fontSize: 28, fontWeight: "700" }}>المحفظة</Text>
        <CaptainFunding key={JSON.stringify([standing.actorId, standing.version])} standing={standing} />
        <View style={{ padding: 18, gap: 8, borderWidth: 1, borderColor: theme.borderColor,
          borderRadius: 14, backgroundColor: theme.surface }}>
          <Text accessibilityRole="header" style={{ color: theme.color, fontSize: 18, fontWeight: "700" }}>العمليات المالية</Text>
          <Text testID="captain-financial-operations-unavailable" style={{ color: theme.colorSecondary, lineHeight: 26 }}>
            الشحن، والتغطية النقدية، والأرباح، والتسويات والسحب غير متاحة من هذه الشاشة حاليًا.
          </Text>
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}
