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

type SaveState = "idle" | "saving" | "unconfirmed" | "failed";
type StorageKnowledge =
  | { kind: "unknown" }
  | { kind: "confirmed"; preference: ThemePreference }
  | { kind: "uncertain"; fallback: ThemePreference | undefined };
const storageDeadlineMs = 20_000;

export type MobileAppearanceSnapshot = {
  preference: ThemePreference;
  themeName: ThemeName;
  theme: ThemeColors;
  ready: boolean;
  saveState: SaveState;
};

export type MobileAppearanceController = ReturnType<typeof createMobileAppearanceController>;

// App-scoped storage authority and the native write queue outlive preference screens.
export function createMobileAppearanceController({ storage, key, appearance }: {
  storage: AppearanceStorage;
  key: string;
  appearance: AppearancePort;
}) {
  let systemScheme = appearance.getColorScheme();
  let knowledge: StorageKnowledge = { kind: "unknown" };
  let observation: Promise<ThemePreference | undefined> | undefined;
  let writeTail: Promise<void> = Promise.resolve();
  let pendingWrite: Promise<void> | undefined;
  let revision = 0;
  let mounted: object | undefined;
  const listeners = new Set<() => void>();

  function snapshotFor(preference: ThemePreference, ready: boolean, saveState: SaveState): MobileAppearanceSnapshot {
    const themeName = resolveThemeName(preference, systemScheme);
    return { preference, themeName, theme: resolveTheme(themeName), ready, saveState };
  }

  let snapshot = snapshotFor("system", false, "idle");

  function publish(preference: ThemePreference, ready: boolean, saveState: SaveState, applyNative = false) {
    snapshot = snapshotFor(preference, ready, saveState);
    if (!mounted) return;
    if (applyNative) appearance.setColorScheme?.(preference === "system" ? "unspecified" : preference);
    for (const listener of listeners) listener();
  }

  function fallbackPreference(): ThemePreference | undefined {
    switch (knowledge.kind) {
      case "confirmed": return knowledge.preference;
      case "uncertain": return knowledge.fallback;
      case "unknown": return undefined;
    }
  }

  async function observePreference(): Promise<ThemePreference | undefined> {
    const expires = performance.now() + storageDeadlineMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<undefined>(resolve => {
        timer = setTimeout(() => resolve(undefined), storageDeadlineMs);
      });
      const stored = await Promise.race([timeout, storage.getItem(key)]);
      if (stored === undefined || performance.now() >= expires) return undefined;
      return isThemePreference(stored) ? stored : "system";
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  // A read may provide a presentation fallback, but cannot certify a failed
  // native write. Android SharedPreferences may expose a changed in-memory
  // value before disk persistence and may report failure after a successful write.
  function readFallback(): Promise<ThemePreference | undefined> {
    const known = fallbackPreference();
    if (known !== undefined) return Promise.resolve(known);
    observation ??= observePreference().then(preference => {
      if (preference !== undefined && fallbackPreference() === undefined) {
        knowledge = knowledge.kind === "uncertain"
          ? { kind: "uncertain", fallback: preference }
          : { kind: "confirmed", preference };
      }
      return fallbackPreference();
    }).finally(() => {
      observation = undefined;
    });
    return observation;
  }

  async function restore() {
    if (!mounted || snapshot.ready) return;
    const preference = await readFallback();
    if (!mounted || snapshot.ready) return;
    publish(preference ?? "system", true, "idle", true);
  }

  async function settleWrite(write: Promise<void>, intent: number, preference: ThemePreference) {
    // A timeout changes presentation, not physical write ownership. The queue
    // remains exclusive until the native promise actually settles.
    const timer = setTimeout(() => {
      if (intent === revision) publish(preference, true, "unconfirmed");
    }, storageDeadlineMs);
    try {
      try {
        await write;
      } catch (error) {
        // Preserve the last known presentation but retire its persistence
        // receipt. Even a selection of that same value must now write again.
        knowledge = { kind: "uncertain", fallback: fallbackPreference() };
        if (intent === revision) {
          const fallback = await readFallback();
          if (intent === revision) {
            pendingWrite = undefined;
            publish(fallback ?? "system", true, "failed", true);
          }
        }
        throw error;
      }

      // Only a successful native write restores a retired persistence receipt.
      knowledge = { kind: "confirmed", preference };
      if (intent === revision) {
        pendingWrite = undefined;
        publish(preference, true, "idle");
      }
    } finally {
      clearTimeout(timer);
    }
  }

  async function setPreference(preference: ThemePreference) {
    if (!mounted) throw new Error("Appearance controller not mounted");
    if (!isThemePreference(preference)) throw new Error("Invalid theme preference");
    if (snapshot.ready && snapshot.preference === preference) {
      if (pendingWrite) return pendingWrite;
      if (knowledge.kind === "confirmed" && knowledge.preference === preference) return;
    }

    const intent = ++revision;
    const write = writeTail.then(() => storage.setItem(key, preference));
    writeTail = write.then(() => undefined, () => undefined);
    const completion = settleWrite(write, intent, preference);
    pendingWrite = completion;
    publish(preference, true, "saving", true);
    return completion;
  }

  return {
    getSnapshot: () => snapshot,
    canSelectPreference: () => Boolean(mounted) && snapshot.ready && !pendingWrite,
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
