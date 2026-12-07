type Subscription = { remove(): void };
type NativeState = {
  readonly currentState: string | null | undefined;
  addEventListener(type: "change", listener: (state: string) => void): Subscription;
  addEventListener(type: "blur" | "focus", listener: () => void): Subscription;
};
type ForegroundOwner = Readonly<{ sync(): void; hide(): void; stop(): void }>;
type RouteFocusOwner = {
  focus(active: boolean, admit: () => boolean): { setActive(active: boolean): void; dispose(): void };
};

/** One route-scoped interaction boundary. The caller owns data and recovery.
 * Subscribe before sampling current facts; an observed denial during admission
 * is not replaced by a later initial snapshot. */
export function bindRouteForeground(
  platform: string, native: NativeState, open: (active: () => boolean) => ForegroundOwner,
): () => void {
  const isNative = platform === "android" || platform === "ios";
  const browser = platform === "web" && typeof window !== "undefined" && typeof document !== "undefined"
    ? { window, document } : null;
  const removals: (() => void)[] = [];
  let phase: "installing" | "admitted" | "closed" = "installing";
  // Undefined means no event or initial platform snapshot has been observed.
  // Android window focus and application state are independent signals.
  let nativeForeground: boolean | undefined;
  let interactive: boolean | undefined;
  let departed = false;
  let frozen = false;

  function active() {
    if (phase !== "admitted" || interactive !== true) return false;
    if (browser) {
      const { document: doc } = browser;
      return !departed && !frozen && doc.visibilityState === "visible" && doc.hasFocus();
    }
    return isNative && nativeForeground === true && native.currentState === "active";
  }

  const owner = open(active);

  function dispose() {
    if (phase === "closed") return;
    phase = "closed";
    const errors: unknown[] = [];
    // Retire before owner cleanup or listener removal can reenter.
    for (const cleanup of [() => owner.stop(), ...removals]) {
      try { cleanup(); } catch (error) { errors.push(error); }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, "Route foreground cleanup failed");
  }

  function fail(error: unknown): never {
    try { dispose(); }
    catch (cleanup) { throw new AggregateError([error, cleanup], "Route foreground admission failed"); }
    throw error;
  }

  function reconcile() {
    if (phase !== "admitted") return;
    try {
      if (active()) owner.sync();
      else owner.hide();
    } catch (error) { fail(error); }
  }

  function blur() {
    interactive = false;
    reconcile();
  }

  function focus() {
    interactive = browser ? browser.document.hasFocus() : true;
    reconcile();
  }

  function pageHidden() {
    if (departed) return;
    departed = true;
    reconcile();
  }

  function pageShown(event: PageTransitionEvent) {
    if (!browser || (!departed && !event.persisted)) return;
    // Restored documents require new admission even if departure was missed.
    if (!departed) pageHidden();
    departed = false;
    frozen = false;
    interactive = browser.document.hasFocus();
    reconcile();
  }

  function freeze() {
    if (frozen) return;
    frozen = true;
    reconcile();
  }

  function resume() {
    if (!frozen) return;
    frozen = false;
    reconcile();
  }

  try {
    if (browser) {
      const { window: win, document: doc } = browser;
      win.addEventListener("focus", focus);
      removals.push(() => win.removeEventListener("focus", focus));
      win.addEventListener("blur", blur);
      removals.push(() => win.removeEventListener("blur", blur));
      win.addEventListener("pagehide", pageHidden);
      removals.push(() => win.removeEventListener("pagehide", pageHidden));
      win.addEventListener("pageshow", pageShown);
      removals.push(() => win.removeEventListener("pageshow", pageShown));
      doc.addEventListener("visibilitychange", reconcile);
      removals.push(() => doc.removeEventListener("visibilitychange", reconcile));
      doc.addEventListener("freeze", freeze);
      removals.push(() => doc.removeEventListener("freeze", freeze));
      doc.addEventListener("resume", resume);
      removals.push(() => doc.removeEventListener("resume", resume));
      // Initial focus is sampled only if no focus/blur/restoration event has
      // already established the interaction state. Visibility cannot revive blur.
      interactive ??= doc.hasFocus();
    } else if (isNative) {
      const change = native.addEventListener("change", state => {
        nativeForeground = state === "active";
        reconcile();
      });
      removals.push(() => change.remove());
      if (platform === "android") {
        const unfocus = native.addEventListener("blur", blur);
        removals.push(() => unfocus.remove());
        const refocus = native.addEventListener("focus", focus);
        removals.push(() => refocus.remove());
      }
      // Native currentState may have changed while open() ran or listeners
      // were installed. A delivered change event remains an independent veto.
      nativeForeground ??= native.currentState === "active";
      interactive ??= true;
    }
    phase = "admitted";
    reconcile();
    return dispose;
  } catch (error) { fail(error); }
}

/** Adapt a route-scoped interaction owner to the single foreground boundary. */
export function bindRouteFocus(platform: string, native: NativeState, owner: RouteFocusOwner): () => void {
  return bindRouteForeground(platform, native, active => {
    const scope = owner.focus(false, active);
    return {
      sync: () => scope.setActive(true),
      hide: () => scope.setActive(false),
      stop: () => scope.dispose(),
    };
  });
}

/** Native device capabilities do not admit Web interaction. */
export function bindNativeDeviceFocus(platform: string, native: NativeState, owner: RouteFocusOwner): () => void {
  if (platform !== "android" && platform !== "ios") return () => {};
  return bindRouteFocus(platform, native, owner);
}
