import { bindRouteFocus } from "@bthwani/device-readiness/route-foreground";
import type { CaptainStanding } from "@bthwani/dsh";
import { useMobileAppearance } from "@bthwani/expo-experience/appearance";
import { mobileRecoveryStorage as captainDispatchRecoveryStorage } from "@bthwani/expo-experience/recovery-storage";
import { identitySessionClock } from "@bthwani/identity";
import { useFocusEffect } from "expo-router";
import { type ReactNode, useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { AppState, Platform, Pressable, ScrollView, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import type { CaptainSessionView } from "../access/captain-session";
import { useCaptainWorkspace } from "../access/protected-route";
import {
  registerCaptainMissionLocationTask,
  type StartTrackingOutcome,
  startCaptainMissionLocationTracking,
  stopCaptainMissionLocationTracking,
} from "../location/background-location-tracking";
import { createCaptainDispatchAccess } from "./dispatch-access";
import { createCaptainDispatchClient } from "./dispatch-transport";

function CaptainDispatchOffers({
  standing,
  session,
  familyId,
}: Readonly<{ standing: CaptainStanding; session: CaptainSessionView; familyId: string | undefined }>) {
  const { theme } = useMobileAppearance();
  const [owner] = useState(() => {
    const client = createCaptainDispatchClient(session, familyId);
    return createCaptainDispatchAccess(standing, client, identitySessionClock(session), captainDispatchRecoveryStorage);
  });
  const view = useSyncExternalStore(owner.subscribe, owner.getSnapshot, owner.getServerSnapshot);
  useFocusEffect(useCallback(() => bindRouteFocus(Platform.OS, AppState, owner), [owner]));

  const activeAssignmentId = view.kind === "ready" ? (view.activeAssignment?.assignmentId ?? null) : null;
  const [trackingOutcome, setTrackingOutcome] = useState<StartTrackingOutcome | null>(null);

  useEffect(() => {
    let active = true;
    if (Platform.OS !== "android" && Platform.OS !== "ios") {
      setTrackingOutcome(activeAssignmentId ? { status: "unsupported" } : null);
      return;
    }
    if (activeAssignmentId) {
      void registerCaptainMissionLocationTask(() => {}).then(() =>
        startCaptainMissionLocationTracking({
          platform: Platform.OS,
          actorId: standing.actorId,
          assignmentId: activeAssignmentId,
        }),
      ).then((outcome) => {
        if (active) setTrackingOutcome(outcome);
      }).catch(() => {
        if (active) setTrackingOutcome({ status: "unsupported" });
      });
    } else {
      setTrackingOutcome(null);
      void stopCaptainMissionLocationTracking({ platform: Platform.OS }).catch(() => {});
    }
    return () => {
      active = false;
      void stopCaptainMissionLocationTracking({ platform: Platform.OS }).catch(() => {});
    };
  }, [activeAssignmentId, standing.actorId]);

  const button = { minHeight: 48, justifyContent: "center" as const, paddingHorizontal: 16, borderRadius: 10 };
  const outline = { ...button, borderWidth: 1, borderColor: theme.borderColor };
  const primary = { ...button, backgroundColor: theme.interactiveText };
  const panel = { padding: 14, gap: 8, borderWidth: 1, borderRadius: 12, backgroundColor: theme.background };

  return (
    <View style={{ padding: 16, gap: 12, borderWidth: 1, borderColor: theme.borderColor, borderRadius: 14, backgroundColor: theme.surface }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <Text accessibilityRole="header" style={{ color: theme.color, fontSize: 20, fontWeight: "700" }}>التوصيل والمهام</Text>
        <Pressable testID="captain-dispatch-refresh" accessibilityRole="button" onPress={() => owner.refresh()} style={outline}>
          <Text style={{ color: theme.interactiveText, fontWeight: "600" }}>تحديث</Text>
        </Pressable>
      </View>
      <Text testID="captain-standing-verified" style={{ color: theme.successText, fontWeight: "600" }}>حساب الكابتن معتمد</Text>
      {view.kind === "checking" ? (
        <Text testID="captain-dispatch-checking" accessibilityLiveRegion="polite" style={{ color: theme.colorSecondary }}>
          جارٍ التحقق من حالة المهمة والعروض لدى DSH…
        </Text>
      ) : view.kind === "unavailable" ? (
        <View style={{ gap: 10 }}>
          <Text testID="captain-dispatch-unavailable" accessibilityRole="alert" style={{ color: theme.warningText, fontWeight: "600" }}>
            تعذر التحقق من حالة التوصيل. لن تتاح عمليات جديدة حتى اكتمال التحقق.
          </Text>
          <Pressable testID="captain-dispatch-retry" accessibilityRole="button" onPress={() => owner.refresh()} style={{ ...outline, alignSelf: "flex-start" }}>
            <Text style={{ color: theme.interactiveText, fontWeight: "600" }}>إعادة المحاولة</Text>
          </Pressable>
        </View>
      ) : (
        <View style={{ gap: 12 }}>
          {view.actionFeedback ? (
            <Text testID="captain-dispatch-feedback" accessibilityLiveRegion="polite" style={{ color: theme.successText, fontWeight: "600" }}>{view.actionFeedback}</Text>
          ) : null}
          {view.actionError ? (
            <Text testID="captain-dispatch-error" accessibilityRole="alert" style={{ color: theme.warningText, fontWeight: "600" }}>{view.actionError}</Text>
          ) : null}
          {view.activeAssignment ? (
            <View testID="captain-active-assignment" style={{ ...panel, borderColor: theme.successText }}>
              <Text style={{ color: theme.successText, fontWeight: "700", fontSize: 16 }}>لديك مهمة توصيل نشطة</Text>
              <Text style={{ color: theme.color }}>رقم الإسناد: {view.activeAssignment.assignmentId}</Text>
              <Text style={{ color: theme.colorSecondary }}>رقم الطلب: {view.activeAssignment.orderId}</Text>
              {trackingOutcome?.status === "started" || trackingOutcome?.status === "already-running" ? (
                <Text testID="captain-mission-tracking-active" style={{ color: theme.successText }}>
                  تتبع موقع المهمة النشطة مفعّل ويتوقف تلقائيًا عند انتهاء المهمة.
                </Text>
              ) : trackingOutcome?.status === "permission-required" ? (
                <Text testID="captain-mission-tracking-permission" style={{ color: theme.warningText }}>
                  يتطلب تتبع المهمة منح إذن الموقع ({trackingOutcome.scope === "foreground" ? "أثناء الاستخدام" : "في الخلفية"}).
                </Text>
              ) : trackingOutcome?.status === "services-disabled" ? (
                <Text testID="captain-mission-tracking-disabled" style={{ color: theme.warningText }}>
                  خدمات الموقع متوقفة على الجهاز؛ يرجى تفعيلها لتتبع المهمة.
                </Text>
              ) : null}
            </View>
          ) : null}
          {view.pendingRecovery ? (
            <View testID="captain-dispatch-recovery" style={{ ...panel, borderColor: theme.warningText }}>
              <Text accessibilityRole="alert" style={{ color: theme.warningText, fontWeight: "700" }}>
                توجد عملية {view.pendingRecovery.kind === "accept" ? "قبول" : "رفض"} معلقة للعرض {view.pendingRecovery.offerId} بنتيجة غير مؤكدة.
              </Text>
              <Pressable testID="captain-dispatch-recover" accessibilityRole="button" onPress={() => owner.recover()} style={{ ...primary, alignSelf: "flex-start" }}>
                <Text style={{ color: theme.background, fontWeight: "700" }}>استكمال التحقق من العملية</Text>
              </Pressable>
            </View>
          ) : null}
          {!view.activeAssignment && !view.pendingRecovery ? (
            view.offers.length === 0 ? (
              <Text testID="captain-dispatch-empty" style={{ color: theme.colorSecondary }}>لا توجد عروض توصيل متاحة حاليًا.</Text>
            ) : (
              view.offers.map(offer => (
                <View key={offer.offerId} testID={`captain-dispatch-offer-${offer.offerId}`} style={{ ...panel, borderColor: theme.borderColor }}>
                  <Text style={{ color: theme.color, fontWeight: "700", fontSize: 16 }}>منطقة التوصيل: {offer.coarseDeliveryArea}</Text>
                  <Text style={{ color: theme.colorSecondary }}>رقم الطلب: {offer.orderId}</Text>
                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10, paddingTop: 4 }}>
                    <Pressable testID={`captain-dispatch-accept-${offer.offerId}`} accessibilityRole="button" onPress={() => owner.accept(offer.offerId)} style={primary}>
                      <Text style={{ color: theme.background, fontWeight: "700" }}>قبول العرض</Text>
                    </Pressable>
                    <Pressable testID={`captain-dispatch-decline-${offer.offerId}`} accessibilityRole="button" onPress={() => owner.decline(offer.offerId)} style={outline}>
                      <Text style={{ color: theme.color, fontWeight: "600" }}>رفض العرض</Text>
                    </Pressable>
                  </View>
                </View>
              ))
            )
          ) : null}
        </View>
      )}
    </View>
  );
}

/** Present verified Captain standing and owner-backed DSH dispatch. */
export default function CaptainHomeScreen({
  children,
  notifications,
}: Readonly<{ children?: ReactNode; notifications?: ReactNode }>) {
  const { theme } = useMobileAppearance();
  const workspace = useCaptainWorkspace();
  if (!workspace) return null;
  return (
    <SafeAreaView edges={["top", "left", "right"]} style={{ flex: 1, backgroundColor: theme.background }}>
      <ScrollView contentContainerStyle={{ padding: 16, gap: 16, maxWidth: 760, width: "100%", alignSelf: "center" }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
          <Text accessibilityRole="header" style={{ color: theme.color, fontSize: 26, fontWeight: "700", flexShrink: 1 }}>الرئيسية</Text>
          {notifications}
        </View>
        <CaptainDispatchOffers key={JSON.stringify([workspace.standing.actorId, workspace.familyId, workspace.standing.version, workspace.session.sessionExpiresAt])} standing={workspace.standing} session={workspace.session} familyId={workspace.familyId} />
        {children}
      </ScrollView>
    </SafeAreaView>
  );
}
