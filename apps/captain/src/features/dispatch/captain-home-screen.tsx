import { useMobileAppearance } from "@bthwani/tamagui-config/appearance";
import type { ReactNode } from "react";
import { ScrollView, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useCaptainWorkspace } from "../access/protected-route";

/** Present verified account readiness, never infer a delivery assignment. */
export default function CaptainHomeScreen({ children, notifications }: Readonly<{
  children?: ReactNode;
  notifications?: ReactNode;
}>) {
  const { theme } = useMobileAppearance();
  const workspace = useCaptainWorkspace();
  if (!workspace) return null;

  const standing = workspace.standing?.actorId === workspace.session.actorId &&
    workspace.standing.status === "APPROVED" &&
    Number.isSafeInteger(workspace.standing.version) && workspace.standing.version > 0;

  return (
    <SafeAreaView edges={["top", "left", "right"]} style={{ flex: 1, backgroundColor: theme.background }}>
      <ScrollView contentContainerStyle={{ padding: 16, gap: 16, maxWidth: 760, width: "100%", alignSelf: "center" }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
          <Text accessibilityRole="header" style={{ color: theme.color, fontSize: 26, fontWeight: "700", flexShrink: 1 }}>الرئيسية</Text>
          {standing ? notifications : null}
        </View>
        <View style={{ padding: 16, gap: 10, borderWidth: 1, borderColor: theme.borderColor, borderRadius: 14, backgroundColor: theme.surface }}>
          <Text accessibilityRole="header" style={{ color: theme.color, fontSize: 20, fontWeight: "700" }}>مهام التوصيل</Text>
          <Text accessibilityRole="alert" style={{ color: theme.warningText, fontWeight: "700", fontSize: 16 }}>
            استقبال المهام غير متاح حاليًا
          </Text>
          <Text style={{ color: theme.colorSecondary }}>لا يمكنك قبول مهمة أو بدء توصيل حتى تُفعّل الخدمة.</Text>
          {standing ? (
            <Text testID="captain-standing-verified" style={{ color: theme.successText, fontWeight: "600" }}>حساب الكابتن معتمد</Text>
          ) : (
            <Text accessibilityRole="alert" style={{ color: theme.warningText }}>تعذّر التحقق من اعتماد الكابتن. راجع حسابك.</Text>
          )}
        </View>
        {standing ? children : null}
      </ScrollView>
    </SafeAreaView>
  );
}
