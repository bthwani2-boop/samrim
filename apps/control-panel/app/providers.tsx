"use client";
import { isThemePreference, resolveThemeName, type ThemePreference, themePreferences, themes } from "@bthwani/design-system/theme";
import { theme as antTheme, Button, ConfigProvider, Segmented } from "antd";
import arEG from "antd/locale/ar_EG";
import { createContext, type ReactNode, useContext, useEffect, useState } from "react";

type StoredAppearance = {
  actorId: string;
  value: ThemePreference;
  error: "restore" | "save" | null;
};
type AppearanceContextValue = {
  preference: ThemePreference;
  ready: boolean;
  error: StoredAppearance["error"];
  onChange: (value: unknown) => void;
  onRestore: () => void;
};

const AppearanceContext = createContext<AppearanceContextValue | null>(null);
const preferenceKey = (actorId: string) => `bthwani.stage4.operator.theme:${actorId}`;
const labels: Record<ThemePreference, string> = { system: "النظام", light: "فاتح", dark: "داكن" };
const options = themePreferences.map(value => ({ label: labels[value], value }));

function restoreAppearance(actorId: string): StoredAppearance {
  try {
    const value = window.localStorage.getItem(preferenceKey(actorId));
    return { actorId, value: isThemePreference(value) ? value : "system", error: null };
  } catch {
    return { actorId, value: "system", error: "restore" };
  }
}

export function OperatorAppearanceControl() {
  const appearance = useContext(AppearanceContext);
  if (!appearance) return null;
  return (
    <>
      <Segmented
        aria-label="اختيار المظهر"
        value={appearance.preference}
        disabled={!appearance.ready}
        onChange={appearance.onChange}
        options={options}
      />
      {appearance.error === "restore" && <>
        <div role="alert">تعذر استعادة تفضيل المظهر.</div>
        <Button onClick={appearance.onRestore}>إعادة المحاولة</Button>
      </>}
      {appearance.error === "save" && <div role="alert">تعذر حفظ تفضيل المظهر. اختر المظهر المطلوب مرة أخرى.</div>}
    </>
  );
}

export function Providers({ children, cspNonce, operatorActorId }: Readonly<{
  children: ReactNode;
  cspNonce: string;
  operatorActorId: string | null;
}>) {
  const [stored, setStored] = useState<StoredAppearance | null>(null);
  // Never project another actor's preference or storage error.
  const current = stored?.actorId === operatorActorId ? stored : null;
  const pref = current?.value ?? "system";
  const [systemDark, setSystemDark] = useState(false);

  useEffect(() => {
    setStored(operatorActorId ? restoreAppearance(operatorActorId) : null);
  }, [operatorActorId]);

  function selectPreference(value: unknown) {
    if (!operatorActorId || !current || !isThemePreference(value)) return;
    try {
      window.localStorage.setItem(preferenceKey(operatorActorId), value);
      setStored({ actorId: operatorActorId, value, error: null });
    } catch {
      // Keep the last confirmed selection and expose the failed save.
      setStored(previous => previous?.actorId === operatorActorId
        ? { ...previous, error: "save" }
        : previous);
    }
  }

  function retryRestore() {
    if (operatorActorId && current?.error === "restore") {
      setStored(restoreAppearance(operatorActorId));
    }
  }

  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const update = () => setSystemDark(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  const themeName = resolveThemeName(pref, systemDark ? "dark" : "light");
  const colors = themes[themeName];
  useEffect(() => {
    document.documentElement.dataset.theme = themeName;
  }, [themeName]);

  return <ConfigProvider direction="rtl" locale={arEG} csp={{ nonce: cspNonce }} theme={{
    algorithm: themeName === "dark" ? antTheme.darkAlgorithm : antTheme.defaultAlgorithm,
    token: { colorPrimary: colors.actionBackground, colorText: colors.color, colorBgBase: colors.background, colorBorder: colors.borderColor },
  }}>
    <AppearanceContext.Provider value={operatorActorId ? {
      preference: pref, ready: current !== null, error: current?.error ?? null, onChange: selectPreference, onRestore: retryRestore,
    } : null}>
      <section data-theme-preference={pref} style={{
        minHeight: "100dvh", background: "var(--surface-warm)", color: "var(--color-primary)", fontFamily: "system-ui",
      }}>
        {children}
      </section>
    </AppearanceContext.Provider>
  </ConfigProvider>;
}
