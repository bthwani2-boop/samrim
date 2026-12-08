import { usePrimaryNavigation } from "@bthwani/expo-experience/navigation";
import { Tabs } from "expo-router";
import CaptainProtectedRoute from "../../src/features/access/protected-route";

// The protected-route owner admits the workspace once; navigation consumes only its verified context.
export default function CaptainTabsLayout() {
  const { screenOptions } = usePrimaryNavigation();
  return (
    <CaptainProtectedRoute>
      <Tabs screenOptions={screenOptions} backBehavior="history">
        <Tabs.Screen name="home" options={{ title: "الرئيسية" }} />
        <Tabs.Screen name="wallet" options={{ title: "المحفظة" }} />
        <Tabs.Screen name="account" options={{ title: "حسابي" }} />
      </Tabs>
    </CaptainProtectedRoute>
  );
}
