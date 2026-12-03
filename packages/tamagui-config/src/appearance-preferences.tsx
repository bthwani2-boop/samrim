import { useLayoutEffect, useRef } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { useMobileAppearance } from "./appearance";
import { createRadioGroup, type RadioKeyboardSelection } from "./radio-group";

const choices = [
  ["system", "حسب النظام"],
  ["light", "فاتح"],
  ["dark", "داكن"],
] as const;

export default function AppearancePreferences() {
  const { preference, setPreference, canSelectPreference, theme, ready, saveState } = useMobileAppearance();
  const pending = saveState === "saving" || saveState === "unconfirmed";
  const disabled = !ready || pending;
  const keyboardIntent = useRef<RadioKeyboardSelection | undefined>(undefined);

  async function change(next: typeof preference, keyboard?: RadioKeyboardSelection) {
    if (!canSelectPreference()) return;
    keyboardIntent.current = keyboard;
    try {
      await setPreference(next);
      if (keyboardIntent.current === keyboard) keyboardIntent.current = undefined;
    } catch {
      // The committed failure snapshot restores keyboard focus.
    }
  }

  const radio = createRadioGroup({ values: choices.map(([value]) => value), selected: preference, disabled,
    web: Platform.OS === "web", canSelect: canSelectPreference, onSelect: change });

  useLayoutEffect(() => {
    if (pending) return;
    const keyboard = keyboardIntent.current;
    keyboardIntent.current = undefined;
    if (saveState === "failed" && keyboard) radio.restoreFocus(keyboard.target);
  }, [pending, radio, saveState]);

  return (
    <View style={{ backgroundColor: theme.surface, borderWidth: 1, borderColor: theme.borderColor,
      borderRadius: 12, padding: 16, gap: 10 }}>
      <Text accessibilityRole="header" style={{ color: theme.color, fontSize: 18, fontWeight: "700" }}>مظهر التطبيق</Text>
      <Text style={{ color: theme.colorSecondary }}>تفضيل المظهر على هذا الجهاز</Text>
      <View accessibilityRole="radiogroup" accessibilityLabel="مظهر التطبيق"
        style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {choices.map(([value, label]) => {
          const option = radio(value);
          const selected = option["aria-checked"];
          return (
            <Pressable key={value} {...option} accessibilityLabel={label} style={{
                backgroundColor: selected ? theme.actionSoft : theme.surface,
                borderWidth: 1, borderColor: selected ? theme.interactiveText : theme.borderColor,
                borderRadius: 10, minHeight: 48, paddingHorizontal: 14, justifyContent: "center",
                opacity: disabled ? 0.55 : 1,
              }}>
              <Text style={{ color: selected ? theme.interactiveText : theme.color, fontWeight: "600" }}>{radio.label(value, label)}</Text>
            </Pressable>
          );
        })}
      </View>
      {!ready ? <Text accessibilityLiveRegion="polite" style={{ color: theme.colorSecondary }}>جارٍ استعادة المظهر…</Text> : null}
      {saveState === "saving" ? <Text accessibilityLiveRegion="polite" style={{ color: theme.colorSecondary }}>جارٍ حفظ المظهر…</Text> : null}
      {saveState === "unconfirmed" ? <Text accessibilityRole="alert" style={{ color: theme.dangerText }}>تعذّر تأكيد حفظ المظهر. لم تُحسم العملية بعد.</Text> : null}
      {saveState === "failed" ? <Text accessibilityRole="alert" style={{ color: theme.dangerText }}>تعذّر حفظ المظهر. حاول مجددًا.</Text> : null}
    </View>
  );
}
