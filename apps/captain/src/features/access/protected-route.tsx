import { bindRouteFocus } from "@bthwani/device-readiness/route-foreground";
import type { CaptainStanding } from "@bthwani/dsh";
import { useMobileAppearance } from "@bthwani/expo-experience/appearance";
import { Redirect, useFocusEffect } from "expo-router";
import { createContext, type PropsWithChildren, useCallback, useContext, useEffect, useState, useSyncExternalStore } from "react";
import { AppState, Platform, Pressable, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { captainMissionLocation } from "../location/background-location-tracking";
import { leaveCaptainAdmission, readCaptainAdmission } from "./admission-transport";
import type { CaptainSessionView } from "./captain-session";
import { createCaptainProtectedAccess } from "./protected-route-access";

const CaptainWorkspace = createContext<Readonly<{
  session: CaptainSessionView;
  familyId: string | undefined;
  standing: Readonly<CaptainStanding>;
  signOut: () => void;
}> | null>(null);

export function useCaptainWorkspace() {
  return useContext(CaptainWorkspace);
}

/** Protected routes render only a current Identity and DSH owner snapshot. */
export default function CaptainProtectedRoute({ children }: PropsWithChildren) {
  const { theme } = useMobileAppearance();
  const [owner] = useState(() => createCaptainProtectedAccess({
    read: readCaptainAdmission, leave: leaveCaptainAdmission,
  }));
  const access = useSyncExternalStore(owner.subscribe, owner.getSnapshot, owner.getServerSnapshot);
  useFocusEffect(useCallback(() => bindRouteFocus(Platform.OS, AppState, owner), [owner]));

  useEffect(() => {
    if (access.kind !== "allowed") {
      void captainMissionLocation.stop({ platform: Platform.OS }).catch(() => {});
    }
  }, [access.kind]);

  if (access.kind === "denied") return <Redirect href="/" />;

  if (access.kind === "allowed") {
    // Only a still-current actor and DSH revision preserve the navigator
    // during ordinary polling. Focus loss and owner failure unmount it.
    return <CaptainWorkspace.Provider value={Object.freeze({
      session: access.session, familyId: access.familyId, standing: access.standing,
      signOut: () => {
        void captainMissionLocation.stop({ platform: Platform.OS }).catch(() => {});
        owner.signOut(access);
      },
    })}>
      <View key={JSON.stringify([access.session.actorId, access.familyId, access.standing.version])}
        style={{ flex: 1, backgroundColor: theme.background }}>
        {children}
      </View>
    </CaptainWorkspace.Provider>;
  }

  const retry = access.kind === "unavailable" || access.kind === "sign-out-unconfirmed";
  return <SafeAreaView style={{ flex: 1, backgroundColor: theme.background }}>
    <View style={{ flex: 1, justifyContent: "center", padding: 24, gap: 16 }}>
      <Text accessibilityLiveRegion="polite" style={{ color: theme.color }}>
        {access.kind === "checking" ? "جارٍ التحقق من جلسة الكابتن وأهليته..."
          : access.kind === "signing-out" ? "جارٍ إنهاء الجلسة لدى Identity…"
          : access.kind === "sign-out-unconfirmed" ? "تعذّر تأكيد إنهاء الجلسة. أعد محاولة تسجيل الخروج."
          : "تعذر الوصول إلى Identity أو DSH. الوصول محجوب حتى التحقق."}
      </Text>
      {retry ? (
        <Pressable accessibilityRole="button" onPress={() => owner.retry(access)}
          style={{ borderColor: theme.borderColor, borderWidth: 1, borderRadius: 10, minHeight: 48, justifyContent: "center", padding: 12 }}>
          <Text style={{ color: theme.interactiveText }}>
            {access.kind === "sign-out-unconfirmed" ? "إعادة محاولة تسجيل الخروج" : "إعادة التحقق"}
          </Text>
        </Pressable>
      ) : null}
    </View>
  </SafeAreaView>;
}
