import {
  isThemePreference,
  resolveTheme,
  resolveThemeName,
  type ThemeColors,
  type ThemeName,
  type ThemePreference,
} from "@bthwani/design-system/theme";
import { createHttpDeadline } from "@bthwani/http-json";

type SystemScheme = Parameters<typeof resolveThemeName>[1];

type AppearancePort = {
  getColorScheme(): SystemScheme;
  addChangeListener(listener: (event: { colorScheme: SystemScheme }) => void): { remove(): void };
  setColorScheme?(preference: "light" | "dark" | "unspecified"): void;
};

type ExclusiveAppearanceStorage = {
  getItem(key: string): string | null | Promise<string | null>;
  setItem(key: string, value: string): void | Promise<void>;
  subscribe?: never;
};

type SharedAppearanceStorage = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  subscribe(key: string, invalidate: () => void): { remove(): void };
};

export type AppearanceStorage = ExclusiveAppearanceStorage | SharedAppearanceStorage;

type SaveState = "idle" | "saving" | "unconfirmed" | "failed";
type StorageKnowledge =
  | { kind: "unknown" }
  | { kind: "confirmed"; preference: ThemePreference }
  | { kind: "uncertain"; fallback: ThemePreference | undefined };
const storageDeadlineMs = 20_000;
const preferenceFrom = (stored: string | null): ThemePreference => isThemePreference(stored) ? stored : "system";

export type MobileAppearanceSnapshot = {
  preference: ThemePreference;
  themeName: ThemeName;
  theme: ThemeColors;
  ready: boolean;
  saveState: SaveState;
};

export type MobileAppearanceController = ReturnType<typeof createMobileAppearanceController>;

// One app-scoped preference owner. Exclusive native storage has a durable
// write receipt; shared browser storage can change in another document.
export function createMobileAppearanceController({ storage, key, appearance }: {
  storage: AppearanceStorage;
  key: string;
  appearance: AppearancePort;
}) {
  const shared = storage.subscribe === undefined ? undefined : storage;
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
    const deadline = createHttpDeadline(storageDeadlineMs);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (deadline.remaining() <= 0) return undefined;
      const timeout = new Promise<undefined>(resolve => {
        timer = setTimeout(() => resolve(undefined), storageDeadlineMs);
      });
      const stored = await Promise.race([timeout, storage.getItem(key)]);
      if (stored === undefined || deadline.remaining() <= 0) return undefined;
      return preferenceFrom(stored);
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  // Native asynchronous reads may provide a fallback, but never certify a
  // failed native write: an in-memory value can precede disk persistence.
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

  // Web Storage notifications are invalidations, not ordered receipts. Read
  // the current key instead of applying a potentially superseded event value.
  // A failed observation preserves only the previous presentation fallback.
  function observeShared(fallback: ThemePreference | undefined, failedWrite = false): ThemePreference | undefined {
    if (!shared) return fallback;
    let preference: ThemePreference | undefined;
    try {
      const deadline = createHttpDeadline(storageDeadlineMs);
      if (deadline.remaining() > 0) {
        const stored = shared.getItem(key);
        if (deadline.remaining() > 0) preference = preferenceFrom(stored);
      }
    } catch {
      // Storage may be unavailable due to browser policy or a read failure.
    }
    knowledge = preference !== undefined && !failedWrite
      ? { kind: "confirmed", preference }
      : { kind: "uncertain", fallback: preference ?? fallback };
    return fallbackPreference();
  }

  function refreshShared() {
    if (!shared || pendingWrite) return;
    const preference = observeShared(fallbackPreference()) ?? "system";
    const changed = !snapshot.ready || snapshot.preference !== preference;
    if (changed) publish(preference, true, snapshot.saveState, true);
  }

  async function restore() {
    if (!admitted() || snapshot.ready) return;
    if (shared) {
      refreshShared();
      return;
    }
    const preference = await readFallback();
    if (!admitted() || snapshot.ready) return;
    publish(preference ?? "system", true, "idle", true);
  }

  async function settleWrite(write: Promise<void>, intent: number, preference: ThemePreference) {
    // Timeout withdraws confirmation, never releases an unsettled native
    // write. Pending user choices serialize behind the physical storage call.
    const timer = setTimeout(() => {
      if (intent === revision) publish(preference, true, "unconfirmed");
    }, storageDeadlineMs);
    try {
      try {
        await write;
      } catch (error) {
        knowledge = { kind: "uncertain", fallback: fallbackPreference() };
        if (intent === revision) {
          const fallback = shared ? observeShared(fallbackPreference(), true) : await readFallback();
          if (intent === revision) {
            pendingWrite = undefined;
            publish(fallback ?? "system", true, "failed", true);
          }
        }
        throw error;
      }

      knowledge = { kind: "confirmed", preference };
      if (intent === revision) {
        // A concurrent document may have written since this call completed.
        // Reconcile the latest durable value before retiring the pending state.
        const current = shared ? observeShared(preference) ?? preference : preference;
        if (intent === revision) {
          pendingWrite = undefined;
          publish(current, true, "idle", current !== preference);
        }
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
      // Only exclusive storage can reuse its own earlier persistence receipt.
      // Shared storage must execute even the same choice: notification delivery
      // can lag behind a different document's write.
      if (!shared && knowledge.kind === "confirmed" && knowledge.preference === preference) return;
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
      const subscriptions: { remove(): void }[] = [];
      let observationRevision = 0;

      function retire() {
        if (mounted !== lease) return;
        mounted = undefined;
        const failures: unknown[] = [];
        for (const subscription of subscriptions) {
          try { subscription.remove(); }
          catch (error) { failures.push(error); }
        }
        if (failures.length === 1) throw failures[0];
        if (failures.length > 1) throw new AggregateError(failures, "Appearance subscriptions cleanup failed");
      }

      try {
        // Reserve the lifecycle, subscribe before sampling, and refuse stale
        // retained callbacks after unmount. Reconcile shared storage on every
        // mount, including a change delivered while this controller was absent.
        subscriptions.push(appearance.addChangeListener(({ colorScheme }) => {
          if (mounted !== lease) return;
          observationRevision++;
          systemScheme = colorScheme;
          if (lease.admitted && snapshot.preference === "system") {
            publish("system", snapshot.ready, snapshot.saveState);
          }
        }));
        if (shared) {
          subscriptions.push(shared.subscribe(key, () => {
            if (mounted === lease && lease.admitted) refreshShared();
          }));
        }
        const beforeSample = observationRevision;
        const currentScheme = appearance.getColorScheme();
        if (observationRevision === beforeSample) systemScheme = currentScheme;
        refreshShared();
        if (snapshot.ready) applyPlatformPreference(snapshot.preference);
        lease.admitted = true;
        publish(snapshot.preference, snapshot.ready, snapshot.saveState);
        return retire;
      } catch (error) {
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
