import {
  isThemePreference,
  resolveTheme,
  resolveThemeName,
  type ThemeColors,
  type ThemeName,
  type ThemePreference,
} from "@bthwani/design-system/theme";

type SystemScheme = Parameters<typeof resolveThemeName>[1];

type AppearancePort = {
  getColorScheme(): SystemScheme;
  addChangeListener(listener: (event: { colorScheme: SystemScheme }) => void): { remove(): void };
  setColorScheme?(preference: "light" | "dark" | "unspecified"): void;
};

// The controller awaits reads and serializes writes. Platform storage adapters
// may be synchronous or asynchronous; neither owns a second promise boundary.
export type AppearanceStorage = {
  getItem(key: string): string | null | Promise<string | null>;
  setItem(key: string, value: string): void | Promise<void>;
};

export type MobileAppearanceSnapshot = {
  preference: ThemePreference;
  themeName: ThemeName;
  theme: ThemeColors;
  ready: boolean;
};

export type MobileAppearanceController = ReturnType<typeof createMobileAppearanceController>;

// One controller owns one app-scoped preference. Construction is render-safe;
// only a mounted provider may subscribe to or mutate native appearance.
export function createMobileAppearanceController({ storage, key, appearance }: { storage: AppearanceStorage; key: string; appearance: AppearancePort }) {
  let systemScheme = appearance.getColorScheme();
  const listeners = new Set<() => void>();
  const snapshotFor = (preference: ThemePreference, ready: boolean): MobileAppearanceSnapshot => {
    const themeName = resolveThemeName(preference, systemScheme);
    return { preference, themeName, theme: resolveTheme(themeName), ready };
  };
  let snapshot = snapshotFor("system", false);
  let confirmedPreference: ThemePreference = "system";
  let mounted: object | undefined;
  let initialRead: Promise<ThemePreference> | undefined;
  let revision = 0;
  let writeTail: Promise<void> = Promise.resolve();
  let pendingWrite: Promise<void> | undefined;

  const publish = (preference: ThemePreference, ready: boolean, applyNative = false) => {
    snapshot = snapshotFor(preference, ready);
    if (!mounted) return;
    if (applyNative) {
      appearance.setColorScheme?.(preference === "system" ? "unspecified" : preference);
    }
    for (const listener of listeners) listener();
  };

  async function readPreference(): Promise<ThemePreference> {
    try {
      const stored = await storage.getItem(key);
      return isThemePreference(stored) ? stored : "system";
    } catch {
      // Unavailable storage must not prevent initial rendering.
      return "system";
    }
  }

  async function restore() {
    if (!mounted || snapshot.ready) return;
    // React effect replay shares the original read, including a failed read.
    // A user intent marks the snapshot ready before persistence begins.
    initialRead ??= readPreference();
    const preference = await initialRead;
    if (!mounted || snapshot.ready) return;
    confirmedPreference = preference;
    publish(preference, true, true);
  }

  async function setPreference(preference: ThemePreference) {
    if (!mounted) throw new Error("Appearance controller not mounted");
    if (!isThemePreference(preference)) throw new Error("Invalid theme preference");
    if (snapshot.ready && snapshot.preference === preference) return pendingWrite;

    const intent = ++revision;
    const write = writeTail.then(() => storage.setItem(key, preference));
    writeTail = write.then(
      () => undefined,
      () => undefined,
    );
    pendingWrite = write;
    publish(preference, true, true);
    try {
      await write;
      confirmedPreference = preference;
    } catch (error) {
      if (pendingWrite === write) pendingWrite = undefined;
      if (intent === revision) publish(confirmedPreference, true, true);
      throw error;
    } finally {
      if (pendingWrite === write) pendingWrite = undefined;
    }
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    mount() {
      if (mounted) throw new Error("Appearance controller already mounted");
      const lease = {};
      mounted = lease;
      systemScheme = appearance.getColorScheme();
      const subscription = appearance.addChangeListener(({ colorScheme }) => {
        if (mounted !== lease) return;
        systemScheme = colorScheme;
        if (snapshot.preference === "system") publish("system", snapshot.ready);
      });
      // On remount, reapply the current intent rather than rereading storage.
      publish(snapshot.preference, snapshot.ready, snapshot.ready);
      return () => {
        if (mounted !== lease) return;
        mounted = undefined;
        subscription.remove();
      };
    },
    restore,
    setPreference,
  };
}
