import { bindRouteFocus } from "@bthwani/device-readiness/route-foreground";
import type { CaptainStanding } from "@bthwani/dsh";
import { identitySessionClock } from "@bthwani/identity";
import { useMobileAppearance } from "@bthwani/tamagui-config/appearance";
import { useFocusEffect } from "expo-router";
import { type ReactNode, useCallback, useState, useSyncExternalStore } from "react";
import { AppState, Platform, Pressable, ScrollView, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import type { CaptainSessionView } from "../access/captain-session";
import { useCaptainWorkspace } from "../access/protected-route";
import { createCaptainDispatchAccess } from "./dispatch-access";
import { captainDispatchRecoveryStorage } from "./dispatch-recovery-storage";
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

  return (
    <View style={{ padding: 16, gap: 12, borderWidth: 1, borderColor: theme.borderColor, borderRadius: 14, backgroundColor: theme.surface }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <Text accessibilityRole="header" style={{ color: theme.color, fontSize: 20, fontWeight: "700" }}>
          عروض التوصيل المتاحة
        </Text>
        <Pressable
          testID="captain-dispatch-refresh"
          accessibilityRole="button"
          onPress={() => owner.refresh()}
          style={{
            minHeight: 48,
            justifyContent: "center",
            paddingHorizontal: 14,
            borderRadius: 10,
            borderWidth: 1,
            borderColor: theme.borderColor,
          }}
        >
          <Text style={{ color: theme.interactiveText, fontWeight: "600" }}>تحديث</Text>
        </Pressable>
      </View>

      <Text testID="captain-standing-verified" style={{ color: theme.successText, fontWeight: "600" }}>
        حساب الكابتن معتمد
      </Text>

      {view.kind === "checking" ? (
        <Text testID="captain-dispatch-checking" accessibilityLiveRegion="polite" style={{ color: theme.colorSecondary }}>
          جارٍ التحقق من عروض التوصيل لدى DSH…
        </Text>
      ) : view.kind === "unavailable" ? (
        <View style={{ gap: 10 }}>
          <Text testID="captain-dispatch-unavailable" accessibilityRole="alert" style={{ color: theme.warningText, fontWeight: "600" }}>
            تعذر تحميل عروض التوصيل حاليًا.
          </Text>
          <Pressable
            testID="captain-dispatch-retry"
            accessibilityRole="button"
            onPress={() => owner.refresh()}
            style={{
              minHeight: 48,
              alignSelf: "flex-start",
              justifyContent: "center",
              paddingHorizontal: 16,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: theme.borderColor,
            }}
          >
            <Text style={{ color: theme.interactiveText, fontWeight: "600" }}>إعادة المحاولة</Text>
          </Pressable>
        </View>
      ) : (
        <View style={{ gap: 12 }}>
          {view.actionFeedback ? (
            <Text testID="captain-dispatch-feedback" accessibilityLiveRegion="polite" style={{ color: theme.successText, fontWeight: "600" }}>
              {view.actionFeedback}
            </Text>
          ) : null}
          {view.actionError ? (
            <Text testID="captain-dispatch-error" accessibilityRole="alert" style={{ color: theme.warningText, fontWeight: "600" }}>
              {view.actionError}
            </Text>
          ) : null}
          {view.pendingRecovery ? (
            <View
              testID="captain-dispatch-recovery"
              style={{
                padding: 14,
                gap: 10,
                borderWidth: 1,
                borderColor: theme.warningText,
                borderRadius: 12,
                backgroundColor: theme.background,
              }}
            >
              <Text accessibilityRole="alert" style={{ color: theme.warningText, fontWeight: "700" }}>
                توجد عملية {view.pendingRecovery.kind === "accept" ? "قبول" : "رفض"} معلقة للعرض {view.pendingRecovery.offerId} بنتيجة غير مؤكدة.
              </Text>
              <Pressable
                testID="captain-dispatch-recover"
                accessibilityRole="button"
                disabled={view.actingOfferId !== null}
                onPress={() => owner.recover()}
                style={{
                  minHeight: 48,
                  alignSelf: "flex-start",
                  justifyContent: "center",
                  paddingHorizontal: 16,
                  borderRadius: 10,
                  backgroundColor: theme.interactiveText,
                  opacity: view.actingOfferId !== null ? 0.6 : 1,
                }}
              >
                <Text style={{ color: theme.background, fontWeight: "700" }}>
                  {view.actingOfferId === view.pendingRecovery.offerId ? "جارٍ التحقق…" : "استكمال التحقق من العملية"}
                </Text>
              </Pressable>
            </View>
          ) : null}
          {view.activeAssignment ? (
            <View
              testID="captain-active-assignment"
              style={{
                padding: 14,
                gap: 6,
                borderWidth: 1,
                borderColor: theme.successText,
                borderRadius: 12,
                backgroundColor: theme.background,
              }}
            >
              <Text style={{ color: theme.successText, fontWeight: "700", fontSize: 16 }}>
                لديك مهمة توصيل نشطة
              </Text>
              <Text style={{ color: theme.color }}>رقم الإسناد: {view.activeAssignment.assignmentId}</Text>
              <Text style={{ color: theme.colorSecondary }}>رقم الطلب: {view.activeAssignment.orderId}</Text>
            </View>
          ) : view.offers.length === 0 ? (
            <Text testID="captain-dispatch-empty" style={{ color: theme.colorSecondary }}>
              لا توجد عروض توصيل متاحة حاليًا.
            </Text>
          ) : (
            view.offers.map(offer => {
              const busy = view.actingOfferId === offer.offerId;
              const pending = view.pendingRecovery;
              const acceptBlocked =
                view.actingOfferId !== null || (pending !== null && (pending.offerId !== offer.offerId || pending.kind !== "accept"));
              const declineBlocked =
                view.actingOfferId !== null || (pending !== null && (pending.offerId !== offer.offerId || pending.kind !== "decline"));
              return (
                <View
                  key={offer.offerId}
                  testID={`captain-dispatch-offer-${offer.offerId}`}
                  style={{
                    padding: 14,
                    gap: 8,
                    borderWidth: 1,
                    borderColor: theme.borderColor,
                    borderRadius: 12,
                    backgroundColor: theme.background,
                  }}
                >
                  <Text style={{ color: theme.color, fontWeight: "700", fontSize: 16 }}>
                    منطقة التوصيل: {offer.coarseDeliveryArea}
                  </Text>
                  <Text style={{ color: theme.colorSecondary }}>رقم الطلب: {offer.orderId}</Text>
                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10, paddingTop: 4 }}>
                    <Pressable
                      testID={`captain-dispatch-accept-${offer.offerId}`}
                      accessibilityRole="button"
                      disabled={acceptBlocked}
                      onPress={() => owner.accept(offer.offerId)}
                      style={{
                        minHeight: 48,
                        justifyContent: "center",
                        paddingHorizontal: 16,
                        borderRadius: 10,
                        backgroundColor: theme.interactiveText,
                        opacity: acceptBlocked ? 0.6 : 1,
                      }}
                    >
                      <Text style={{ color: theme.background, fontWeight: "700" }}>
                        {busy ? "جارٍ التنفيذ…" : "قبول العرض"}
                      </Text>
                    </Pressable>
                    <Pressable
                      testID={`captain-dispatch-decline-${offer.offerId}`}
                      accessibilityRole="button"
                      disabled={declineBlocked}
                      onPress={() => owner.decline(offer.offerId)}
                      style={{
                        minHeight: 48,
                        justifyContent: "center",
                        paddingHorizontal: 16,
                        borderRadius: 10,
                        borderWidth: 1,
                        borderColor: theme.borderColor,
                        opacity: declineBlocked ? 0.6 : 1,
                      }}
                    >
                      <Text style={{ color: theme.color, fontWeight: "600" }}>رفض العرض</Text>
                    </Pressable>
                  </View>
                </View>
              );
            })
          )}
        </View>
      )}
    </View>
  );
}

/** Present verified Captain standing and owner-backed DSH dispatch offers. */
export default function CaptainHomeScreen({
  children,
  notifications,
}: Readonly<{
  children?: ReactNode;
  notifications?: ReactNode;
}>) {
  const { theme } = useMobileAppearance();
  const workspace = useCaptainWorkspace();
  if (!workspace) return null;

  return (
    <SafeAreaView edges={["top", "left", "right"]} style={{ flex: 1, backgroundColor: theme.background }}>
      <ScrollView contentContainerStyle={{ padding: 16, gap: 16, maxWidth: 760, width: "100%", alignSelf: "center" }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
          <Text accessibilityRole="header" style={{ color: theme.color, fontSize: 26, fontWeight: "700", flexShrink: 1 }}>
            الرئيسية
          </Text>
          {notifications}
        </View>
        <CaptainDispatchOffers standing={workspace.standing} session={workspace.session} familyId={workspace.familyId} />
        {children}
      </ScrollView>
    </SafeAreaView>
  );
}
