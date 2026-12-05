type Subscription = { remove(): void };
type NativeState = {
  readonly currentState: string | null | undefined;
  addEventListener(type: "change", listener: (state: string) => void): Subscription;
  addEventListener(type: "blur" | "focus", listener: () => void): Subscription;
};
type ForegroundOwner = Readonly<{ sync(): void; hide(): void; stop(): void }>;
type RouteFocusOwner = {
  focus(active: boolean): { setActive(active: boolean): void; dispose(): void };
};

/** One route-scoped platform interaction boundary. The caller owns data and
 * operation recovery. No operation is admitted before every listener exists.
 */
export function bindRouteForeground(
  platform: string, native: NativeState, open: (active: () => boolean) => ForegroundOwner,
): () => void {
  const isNative = platform === "android" || platform === "ios";
  const browser = platform === "web" && typeof window !== "undefined" && typeof document !== "undefined"
    ? { window, document } : null;
  let nativeForeground = native.currentState === "active";
  let interactive = browser ? browser.document.hasFocus() : isNative;
  // Departure and freezing are independent of focus and visibility. In
  // Chromium, resume can precede pageshow when returning from the page cache.
  let departed = false;
  let frozen = false;
  let admitted = false;
  let closed = false;
  const removals: (() => void)[] = [];

  const active = () => admitted && !closed && interactive && (browser
    ? !departed && !frozen && browser.document.visibilityState === "visible" && browser.document.hasFocus()
    : isNative && nativeForeground && native.currentState === "active");
  const owner = open(active);

  function dispose() {
    if (closed) return;
    closed = true;
    const errors: unknown[] = [];
    // Retire the scope before any owner or listener cleanup can reenter.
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
    if (!admitted || closed) return;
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
    // A restored document must not retain an old admission even if its
    // departure was not observed. An initial load is already admitted above.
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
      // Visibility alone cannot erase an independent blur or suspension.
      doc.addEventListener("visibilitychange", reconcile);
      removals.push(() => doc.removeEventListener("visibilitychange", reconcile));
      doc.addEventListener("freeze", freeze);
      removals.push(() => doc.removeEventListener("freeze", freeze));
      doc.addEventListener("resume", resume);
      removals.push(() => doc.removeEventListener("resume", resume));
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
    }
    admitted = true;
    reconcile();
    return dispose;
  } catch (error) { fail(error); }
}

/** Adapt a route-scoped interaction owner to the single foreground boundary. */
export function bindRouteFocus(platform: string, native: NativeState, owner: RouteFocusOwner): () => void {
  return bindRouteForeground(platform, native, () => {
    const scope = owner.focus(false);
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
