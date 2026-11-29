import { resolveTheme, type ThemePreference } from "@bthwani/design-system/theme";
import * as React from "react";
import { Appearance, Platform } from "react-native";
import { TamaguiProvider, Theme } from "tamagui";
import {
  type AppearanceStorage,
  createMobileAppearanceController,
  type MobileAppearanceController,
  type MobileAppearanceSnapshot,
} from "./appearance-controller";
import { tamaguiConfig } from "./index";

const webStorage: AppearanceStorage = {
  getItem(key) {
    return window.localStorage.getItem(key);
  },
  setItem(key, value) {
    window.localStorage.setItem(key, value);
  },
};

function useAppearanceController(
  key: string,
  nativeGetItem: AppearanceStorage["getItem"],
  nativeSetItem: AppearanceStorage["setItem"],
): MobileAppearanceController {
  const storage = React.useMemo<AppearanceStorage>(
    () => Platform.OS === "web" ? webStorage : { getItem: nativeGetItem, setItem: nativeSetItem },
    [nativeGetItem, nativeSetItem],
  );
  return React.useMemo(() => createMobileAppearanceController({ storage, key, appearance: Appearance }), [key, storage]);
}

const AppearanceContext = React.createContext<MobileAppearanceController | null>(null);

// SSR and initial hydration use the same immutable, not-yet-restored snapshot.
const serverAppearance: MobileAppearanceSnapshot = {
  preference: "system",
  themeName: "light",
  theme: resolveTheme("light"),
  ready: false,
  saveState: "idle",
};
const getServerAppearance = () => serverAppearance;

export function AppearanceProvider({ controller, children }: { controller: MobileAppearanceController; children: React.ReactNode }) {
  React.useEffect(() => {
    const unmount = controller.mount();
    void controller.restore();
    return unmount;
  }, [controller]);
  return <AppearanceContext.Provider value={controller}>{children}</AppearanceContext.Provider>;
}

export function useMobileAppearance(): MobileAppearanceSnapshot & {
  canSelectPreference(): boolean;
  setPreference(preference: ThemePreference): Promise<void>;
} {
  const controller = React.useContext(AppearanceContext);
  if (!controller) throw new Error("AppearanceProvider required");
  return {
    ...React.useSyncExternalStore(controller.subscribe, controller.getSnapshot, getServerAppearance),
    canSelectPreference: controller.canSelectPreference,
    setPreference: controller.setPreference,
  };
}

export function MobileThemeProvider({ children }: { children: React.ReactNode }) {
  const { themeName } = useMobileAppearance();
  return (
    <TamaguiProvider config={tamaguiConfig} defaultTheme={themeName}>
      <Theme name={themeName}>{children}</Theme>
    </TamaguiProvider>
  );
}

export function createMobileAppearanceRoot(
  key: string,
  nativeGetItem: AppearanceStorage["getItem"],
  nativeSetItem: AppearanceStorage["setItem"],
  renderRoutes: (background: string) => React.ReactNode,
) {
  function Routes() {
    const { theme } = useMobileAppearance();
    return <MobileThemeProvider>{renderRoutes(theme.background)}</MobileThemeProvider>;
  }
  return function RootLayout() {
    const controller = useAppearanceController(key, nativeGetItem, nativeSetItem);
    return (
      <AppearanceProvider controller={controller}>
        <Routes />
      </AppearanceProvider>
    );
  };
}
