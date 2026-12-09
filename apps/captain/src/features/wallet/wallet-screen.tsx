import { bindRouteFocus } from "@bthwani/device-readiness/route-foreground";
import type { CaptainStanding } from "@bthwani/dsh";
import { useMobileAppearance } from "@bthwani/expo-experience/appearance";
import { identitySessionClock } from "@bthwani/identity";
import { useFocusEffect } from "expo-router";
import { useCallback, useState, useSyncExternalStore } from "react";
import { AppState, Platform, Pressable, ScrollView, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import type { CaptainSessionView } from "../access/captain-session";
import { useCaptainWorkspace } from "../access/protected-route";
import { createCaptainWalletAccess } from "./wallet-access";
import { createCaptainWalletReaders } from "./wallet-transport";

function CaptainFunding({ standing, session, familyId }: Readonly<{ standing: CaptainStanding; session: CaptainSessionView; familyId: string | undefined }>) {
  const { theme } = useMobileAppearance();
  const [owner] = useState(() => {
    const readers = createCaptainWalletReaders(session, familyId);
    return createCaptainWalletAccess(standing, readers.read, readers.page, identitySessionClock(session));
  });
  const view = useSyncExternalStore(owner.subscribe, owner.getSnapshot, owner.getServerSnapshot);
  useFocusEffect(useCallback(() => bindRouteFocus(Platform.OS, AppState, owner), [owner]));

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
        <View style={{ gap: 8 }}>
          <Text testID="captain-personal-funding" accessibilityLiveRegion="polite"
            style={{ color: theme.color, fontSize: 24, fontWeight: "700" }}>
            {view.coverage.postedPersonalFundingYer} ريال يمني
          </Text>
          <View style={{ gap: 4, paddingTop: 6, borderTopWidth: 1, borderColor: theme.borderColor }}>
            <Text style={{ color: theme.colorSecondary }}>التغطية النقدية المتاحة (COD)</Text>
            <Text testID="captain-cod-available" style={{ color: theme.color, fontSize: 20, fontWeight: "700" }}>
              {view.coverage.availableCodCoverYer} ريال يمني
            </Text>
            <Text testID="captain-cod-held" style={{ color: theme.colorSecondary }}>
              محجوز لطلبات نقدية نشطة: {view.coverage.activeCodHoldYer} ريال يمني
            </Text>
            <Text testID="captain-cod-debited" style={{ color: theme.colorSecondary }}>
              مخصوم مقابل تحصيل نقدي: {view.coverage.debitedCodYer} ريال يمني
            </Text>
          </View>
        </View>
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
          disabled={view.kind === "ready" && (view.refreshing || view.loadingMore)}
          accessibilityState={{ disabled: view.kind === "ready" && (view.refreshing || view.loadingMore), busy: view.kind === "ready" && (view.refreshing || view.loadingMore) }}
          onPress={() => owner.refresh(view)}
          style={{ minHeight: 48, justifyContent: "center", borderWidth: 1,
            borderColor: theme.borderColor, borderRadius: 10, paddingHorizontal: 12 }}>
          <Text style={{ color: theme.interactiveText, fontWeight: "600" }}>تحديث التمويل الشخصي</Text>
        </Pressable>
      ) : null}
      {view.kind === "ready" ? (
        <View style={{ gap: 12 }}>
          <Text accessibilityRole="header" style={{ color: theme.color, fontSize: 18, fontWeight: "700" }}>سجل التمويل الشخصي</Text>
          {view.history.items.length === 0 ? (
            <Text testID="captain-funding-history-empty" style={{ color: theme.colorSecondary }}>لا توجد عمليات تمويل مسجّلة.</Text>
          ) : view.history.items.map(item => (
            <View key={item.fundingId} testID="captain-funding-transaction" style={{ gap: 4, paddingVertical: 8, borderBottomWidth: 1, borderColor: theme.borderColor }}>
              <Text style={{ color: theme.color, fontWeight: "600" }}>
                {item.reversesFundingId ? "عكس تمويل −" : "تمويل +"} {item.amountYer} ريال يمني
              </Text>
              <Text style={{ color: theme.colorSecondary }}>معرّف العملية</Text>
              <Text selectable style={{ color: theme.color, writingDirection: "auto" }}>{item.fundingId}</Text>
              <Text style={{ color: theme.colorSecondary }}>وقت التسجيل (UTC)</Text>
              <Text selectable style={{ color: theme.color, writingDirection: "auto" }}>{item.postedAt}</Text>
              {item.reversesFundingId ? <>
                <Text style={{ color: theme.colorSecondary }}>معرّف التمويل الأصلي</Text>
                <Text selectable style={{ color: theme.color, writingDirection: "auto" }}>{item.reversesFundingId}</Text>
              </> : null}
            </View>
          ))}
          {view.history.hasMore ? (
            <Pressable accessibilityRole="button" testID="captain-funding-load-more"
              disabled={view.refreshing || view.loadingMore}
              accessibilityState={{ disabled: view.refreshing || view.loadingMore, busy: view.loadingMore }}
              onPress={() => owner.loadMore(view)}
              style={{ minHeight: 48, justifyContent: "center", borderWidth: 1, borderColor: theme.borderColor, borderRadius: 10, paddingHorizontal: 12 }}>
              <Text style={{ color: theme.interactiveText, fontWeight: "600" }}>{view.loadingMore ? "جارٍ التحقق…" : "عرض العمليات الأقدم"}</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
      <Text style={{ color: theme.colorSecondary, lineHeight: 26 }}>
        التغطية النقدية المتاحة مشتقة من تمويلك الشخصي لدى WLT ولا تمثل أرباحًا أو مبالغ قابلة للسحب.
      </Text>
    </View>
  );
}

export default function CaptainWalletScreen() {
  const { theme } = useMobileAppearance();
  const workspace = useCaptainWorkspace();
  if (!workspace) return null;
  const standing = workspace.standing;
  return (
    <SafeAreaView edges={["top", "left", "right"]} style={{ flex: 1, backgroundColor: theme.background }}>
      <ScrollView contentContainerStyle={{ padding: 20, gap: 16, maxWidth: 760, width: "100%", alignSelf: "center" }}>
        <Text accessibilityRole="header" style={{ color: theme.color, fontSize: 28, fontWeight: "700" }}>المحفظة</Text>
        <CaptainFunding key={JSON.stringify([standing.actorId, workspace.familyId, standing.version, workspace.session.sessionExpiresAt])} standing={standing} session={workspace.session} familyId={workspace.familyId} />
        <View style={{ padding: 18, gap: 8, borderWidth: 1, borderColor: theme.borderColor,
          borderRadius: 14, backgroundColor: theme.surface }}>
          <Text accessibilityRole="header" style={{ color: theme.color, fontSize: 18, fontWeight: "700" }}>العمليات المالية</Text>
          <Text testID="captain-financial-operations-unavailable" style={{ color: theme.colorSecondary, lineHeight: 26 }}>
            الشحن، والأرباح، والتسويات والسحب غير متاحة من هذه الشاشة حاليًا.
          </Text>
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}
