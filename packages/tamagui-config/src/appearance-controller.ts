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

export type AppearanceStorage = {
  getItem(key: string): string | null | Promise<string | null>;
  setItem(key: string, value: string): void | Promise<void>;
};

type SaveState = "idle" | "saving" | "failed";

export type MobileAppearanceSnapshot = {
  preference: ThemePreference;
  themeName: ThemeName;
  theme: ThemeColors;
  ready: boolean;
  saveState: SaveState;
};

export type MobileAppearanceController = ReturnType<typeof createMobileAppearanceController>;

// One app-scoped owner holds confirmed and optimistic preference, write lifecycle,
// and native appearance. A newly mounted consumer observes the same save state.
export function createMobileAppearanceController({ storage, key, appearance }: { storage: AppearanceStorage; key: string; appearance: AppearancePort }) {
  let systemScheme = appearance.getColorScheme();
  const listeners = new Set<() => void>();
  function snapshotFor(preference: ThemePreference, ready: boolean, saveState: SaveState): MobileAppearanceSnapshot {
    const themeName = resolveThemeName(preference, systemScheme);
    return { preference, themeName, theme: resolveTheme(themeName), ready, saveState };
  }

  let snapshot = snapshotFor("system", false, "idle");
  let confirmedPreference: ThemePreference = "system";
  let mounted: object | undefined;
  let initialRead: Promise<ThemePreference> | undefined;
  let revision = 0;
  let writeTail: Promise<void> = Promise.resolve();
  let pendingWrite: Promise<void> | undefined;

  function publish(preference: ThemePreference, ready: boolean, saveState: SaveState, applyNative = false) {
    snapshot = snapshotFor(preference, ready, saveState);
    if (!mounted) return;
    if (applyNative) appearance.setColorScheme?.(preference === "system" ? "unspecified" : preference);
    for (const listener of listeners) listener();
  }

  async function readPreference(): Promise<ThemePreference> {
    try {
      const stored = await storage.getItem(key);
      return isThemePreference(stored) ? stored : "system";
    } catch {
      return "system";
    }
  }

  async function restore() {
    if (!mounted || snapshot.ready) return;
    initialRead ??= readPreference();
    const preference = await initialRead;
    if (!mounted || snapshot.ready) return;
    confirmedPreference = preference;
    publish(preference, true, "idle", true);
  }

  async function setPreference(preference: ThemePreference) {
    if (!mounted) throw new Error("Appearance controller not mounted");
    if (!isThemePreference(preference)) throw new Error("Invalid theme preference");
    if (snapshot.ready && snapshot.preference === preference) return pendingWrite;

    const intent = ++revision;
    const write = writeTail.then(() => storage.setItem(key, preference));
    writeTail = write.then(() => undefined, () => undefined);
    pendingWrite = write;
    publish(preference, true, "saving", true);

    try {
      await write;
      confirmedPreference = preference;
    } catch (error) {
      if (intent === revision) {
        pendingWrite = undefined;
        publish(confirmedPreference, true, "failed", true);
      }
      throw error;
    }

    // A superseded write can update the durable baseline, never the newer intent.
    if (intent === revision) {
      pendingWrite = undefined;
      publish(preference, true, "idle");
    }
  }

  return {
    getSnapshot: () => snapshot,
    canSelectPreference: () => Boolean(mounted) && snapshot.ready && snapshot.saveState !== "saving",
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
        if (snapshot.preference === "system") publish("system", snapshot.ready, snapshot.saveState);
      });
      publish(snapshot.preference, snapshot.ready, snapshot.saveState, snapshot.ready);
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
