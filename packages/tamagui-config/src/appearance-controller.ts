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

// One app-scoped owner holds observed durable state, optimistic intent and
// save lifecycle independently of mounted preference surfaces.
export function createMobileAppearanceController({ storage, key, appearance }: { storage: AppearanceStorage; key: string; appearance: AppearancePort }) {
  let systemScheme = appearance.getColorScheme();
  const listeners = new Set<() => void>();
  function snapshotFor(preference: ThemePreference, ready: boolean, saveState: SaveState): MobileAppearanceSnapshot {
    const themeName = resolveThemeName(preference, systemScheme);
    return { preference, themeName, theme: resolveTheme(themeName), ready, saveState };
  }

  let snapshot = snapshotFor("system", false, "idle");
  // Undefined means durable state is unknown, not that the system default was stored.
  let confirmedPreference: ThemePreference | undefined;
  let baselineRead: Promise<ThemePreference | undefined> | undefined;
  let mounted: object | undefined;
  let revision = 0;
  let writeTail: Promise<void> = Promise.resolve();
  let pendingWrite: Promise<void> | undefined;

  function publish(preference: ThemePreference, ready: boolean, saveState: SaveState, applyNative = false) {
    snapshot = snapshotFor(preference, ready, saveState);
    if (!mounted) return;
    if (applyNative) appearance.setColorScheme?.(preference === "system" ? "unspecified" : preference);
    for (const listener of listeners) listener();
  }

  async function observePreference(): Promise<ThemePreference | undefined> {
    try {
      const stored = await storage.getItem(key);
      return isThemePreference(stored) ? stored : "system";
    } catch {
      // An unavailable read is not evidence of an absent or invalid value.
      return undefined;
    }
  }

  function readBaseline(): Promise<ThemePreference | undefined> {
    if (confirmedPreference !== undefined) return Promise.resolve(confirmedPreference);
    // Share concurrent observation only; a failed observation is never cached as durable truth.
    baselineRead ??= observePreference().then(preference => {
      confirmedPreference ??= preference;
      return confirmedPreference;
    }).finally(() => {
      baselineRead = undefined;
    });
    return baselineRead;
  }

  async function restore() {
    if (!mounted || snapshot.ready) return;
    const preference = await readBaseline();
    if (!mounted || snapshot.ready) return;
    publish(preference ?? "system", true, "idle", true);
  }

  async function settleWrite(write: Promise<void>, intent: number, preference: ThemePreference) {
    try {
      await write;
      confirmedPreference = preference;
    } catch (error) {
      if (intent === revision) {
        const baseline = confirmedPreference ?? await readBaseline();
        // Recovery must not overwrite a newer intent or confirm an unavailable default.
        if (intent === revision) {
          pendingWrite = undefined;
          publish(baseline ?? "system", true, "failed", true);
        }
      }
      throw error;
    }

    if (intent === revision) {
      pendingWrite = undefined;
      publish(preference, true, "idle");
    }
  }

  async function setPreference(preference: ThemePreference) {
    if (!mounted) throw new Error("Appearance controller not mounted");
    if (!isThemePreference(preference)) throw new Error("Invalid theme preference");
    if (snapshot.ready && snapshot.preference === preference &&
        (pendingWrite || confirmedPreference === preference)) return pendingWrite;

    const intent = ++revision;
    const write = writeTail.then(() => storage.setItem(key, preference));
    // Serialize durable writes, not recovery of superseded presentation state.
    writeTail = write.then(() => undefined, () => undefined);
    const completion = settleWrite(write, intent, preference);
    pendingWrite = completion;
    publish(preference, true, "saving", true);
    return completion;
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
