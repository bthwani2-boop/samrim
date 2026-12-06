import {
  isThemePreference,
  resolveTheme,
  resolveThemeName,
  type ThemeColors,
  type ThemeName,
  type ThemePreference,
} from "@bthwani/design-system/theme";
import { createDeviceReadWindow } from "@bthwani/device-readiness";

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
  let mounted: { admitted: boolean } | undefined;
  const admitted = () => mounted?.admitted === true;
  const listeners = new Set<() => void>();

  function snapshotFor(preference: ThemePreference, ready: boolean, saveState: SaveState): MobileAppearanceSnapshot {
    const themeName = resolveThemeName(preference, systemScheme);
    return Object.freeze({ preference, themeName, theme: resolveTheme(themeName), ready, saveState });
  }

  let snapshot = snapshotFor("system", false, "idle");

  function applyPlatformPreference(preference: ThemePreference) {
    appearance.setColorScheme?.(preference === "system" ? "unspecified" : preference);
  }

  function publish(preference: ThemePreference, ready: boolean, saveState: SaveState, applyNative = false) {
    snapshot = snapshotFor(preference, ready, saveState);
    if (!admitted()) return;
    if (applyNative) applyPlatformPreference(preference);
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
    const withinDeadline = createDeviceReadWindow(storageDeadlineMs);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (!withinDeadline()) return undefined;
      const timeout = new Promise<undefined>(resolve => {
        timer = setTimeout(() => resolve(undefined), storageDeadlineMs);
      });
      const stored = await Promise.race([timeout, storage.getItem(key)]);
      if (stored === undefined || !withinDeadline()) return undefined;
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
    if (!admitted() || snapshot.ready) return;
    const preference = await readFallback();
    if (!admitted() || snapshot.ready) return;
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
    if (!admitted()) throw new Error("Appearance controller not mounted");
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
    canSelectPreference: () => admitted() && snapshot.ready && !pendingWrite,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    mount() {
      if (mounted) throw new Error("Appearance controller already mounted");
      const lease = { admitted: false };
      mounted = lease;
      let subscription: ReturnType<AppearancePort["addChangeListener"]> | undefined;
      let observationRevision = 0;

      function retire() {
        if (mounted !== lease) return;
        mounted = undefined;
        subscription?.remove();
      }

      try {
        // Reserve the lifecycle, subscribe first, then sample the native owner.
        // An event delivered during the sample is newer than its initial value.
        subscription = appearance.addChangeListener(({ colorScheme }) => {
          if (mounted !== lease) return;
          observationRevision++;
          systemScheme = colorScheme;
          if (lease.admitted && snapshot.preference === "system") {
            publish("system", snapshot.ready, snapshot.saveState);
          }
        });
        const beforeSample = observationRevision;
        const currentScheme = appearance.getColorScheme();
        if (observationRevision === beforeSample) systemScheme = currentScheme;
        if (snapshot.ready) applyPlatformPreference(snapshot.preference);
        lease.admitted = true;
        publish(snapshot.preference, snapshot.ready, snapshot.saveState);
        return retire;
      } catch (error) {
        // Failed subscription, sampling, or application must not leave a
        // phantom mount or an authorized retained callback.
        try {
          retire();
        } catch (cleanup) {
          throw new AggregateError([error, cleanup], "Appearance admission failed");
        }
        throw error;
      }
    },
    restore,
    setPreference,
  };
}
