import { useMobileAppearance } from "@bthwani/tamagui-config/appearance";
import AppearancePreferences from "@bthwani/tamagui-config/appearance-preferences";
import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import type { Metadata } from "expo-router/server";
import { Pressable, ScrollView, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useCaptainWorkspace } from "../../src/features/access/protected-route";

const pageTitle = "بثواني — حساب الكابتن";

export function generateMetadata(): Metadata {
  return { title: pageTitle };
}

export default function CaptainAccountRoute() {
  const { theme } = useMobileAppearance();
  const workspace = useCaptainWorkspace();
  if (!workspace) return null;

  const approved = workspace.standing?.actorId === workspace.session.actorId &&
    workspace.standing.status === "APPROVED" &&
    Number.isSafeInteger(workspace.standing.version) && workspace.standing.version > 0;
  const expires = new Intl.DateTimeFormat("ar", { dateStyle: "medium", timeStyle: "short" })
    .format(new Date(workspace.session.sessionExpiresAt));

  return (
    <>
      <WebDocumentTitle title={pageTitle} />
      <SafeAreaView edges={["top", "left", "right"]} style={{ flex: 1, backgroundColor: theme.background }}>
        <ScrollView contentContainerStyle={{ padding: 20, gap: 16, maxWidth: 760, width: "100%", alignSelf: "center" }}>
          <Text accessibilityRole="header" style={{ color: theme.color, fontSize: 28, fontWeight: "700" }}>حسابي</Text>
          <View style={{ gap: 10, padding: 16, borderRadius: 14, borderWidth: 1,
            backgroundColor: theme.surface, borderColor: theme.borderColor }}>
            {approved ? (
              <Text style={{ color: theme.successText, fontWeight: "700" }}>حساب الكابتن معتمد</Text>
            ) : (
              <Text accessibilityRole="alert" style={{ color: theme.warningText }}>تعذّر التحقق من اعتماد الكابتن.</Text>
            )}
            <Text style={{ color: theme.colorSecondary }}>تنتهي الجلسة الحالية في {expires}</Text>
          </View>
          <AppearancePreferences />
          <Pressable accessibilityRole="button" onPress={workspace.signOut}
            style={{ minHeight: 48, paddingHorizontal: 14, justifyContent: "center", alignSelf: "flex-start",
              borderRadius: 10, borderWidth: 1, borderColor: theme.borderColor }}>
            <Text style={{ color: theme.dangerText, fontWeight: "700" }}>تسجيل الخروج</Text>
          </Pressable>
        </ScrollView>
      </SafeAreaView>
    </>
  );
}
