import { isThemePreference, resolveThemeName, type ThemePreference, themePreferences } from "@bthwani/design-system/theme";
import { createContext, type ReactNode, useContext, useLayoutEffect, useState } from "react";
import { OperatorButton } from "../components/operator-ui";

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
      <fieldset aria-label="اختيار المظهر" className="op-segmented">
        {options.map(option => (
          <label key={option.value} className="op-segmented__item" data-checked={appearance.preference === option.value}>
            <input
              type="radio"
              name="operator-appearance"
              value={option.value}
              checked={appearance.preference === option.value}
              disabled={!appearance.ready}
              onChange={() => appearance.onChange(option.value)}
            />
            <span>{option.label}</span>
          </label>
        ))}
      </fieldset>
      {appearance.error === "restore" && (
        <>
          <div role="alert">تعذر استعادة تفضيل المظهر.</div>
          <OperatorButton onClick={appearance.onRestore}>إعادة المحاولة</OperatorButton>
        </>
      )}
      {appearance.error === "save" && <div role="alert">تعذر حفظ تفضيل المظهر. اختر المظهر المطلوب مرة أخرى.</div>}
    </>
  );
}

export function OperatorAppearanceProvider({
  children,
  operatorActorId,
}: Readonly<{
  children: ReactNode;
  operatorActorId: string | null;
}>) {
  const [stored, setStored] = useState<StoredAppearance | null>(null);
  // Never project another actor's preference or storage error.
  const current = stored?.actorId === operatorActorId ? stored : null;
  const pref = current?.value ?? "system";
  const [systemDark, setSystemDark] = useState(false);

  useLayoutEffect(() => {
    setStored(operatorActorId ? restoreAppearance(operatorActorId) : null);
  }, [operatorActorId]);

  function selectPreference(value: unknown) {
    if (!operatorActorId || !current || !isThemePreference(value)) return;
    try {
      window.localStorage.setItem(preferenceKey(operatorActorId), value);
      setStored({ actorId: operatorActorId, value, error: null });
    } catch {
      // Keep the last confirmed selection and expose the failed save.
      setStored(previous => (previous?.actorId === operatorActorId ? { ...previous, error: "save" } : previous));
    }
  }

  function retryRestore() {
    if (operatorActorId && current?.error === "restore") {
      setStored(restoreAppearance(operatorActorId));
    }
  }

  useLayoutEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const update = () => setSystemDark(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  const themeName = resolveThemeName(pref, systemDark ? "dark" : "light");

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = themeName;
  }, [themeName]);

  return (
    <AppearanceContext.Provider
      value={
        operatorActorId
          ? {
              preference: pref,
              ready: current !== null,
              error: current?.error ?? null,
              onChange: selectPreference,
              onRestore: retryRestore,
            }
          : null
      }
    >
      <section
        data-theme-preference={pref}
        style={{
          minHeight: "100dvh",
          background: "var(--surface-warm)",
          color: "var(--color-primary)",
          fontFamily: "system-ui",
        }}
      >
        {children}
      </section>
    </AppearanceContext.Provider>
  );
}
