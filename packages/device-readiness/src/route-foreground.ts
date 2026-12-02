type Subscription = { remove(): void };
type NativeState = {
  readonly currentState: string | null | undefined;
  addEventListener(type: "change", listener: (state: string) => void): Subscription;
  addEventListener(type: "blur" | "focus", listener: () => void): Subscription;
};
type ForegroundOwner = Readonly<{ sync(): void; hide(): void; stop(): void }>;
type NativeFocusOwner = {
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
  let admitted = false;
  let closed = false;
  const removals: (() => void)[] = [];
  const active = () => admitted && !closed && interactive && (browser
    ? browser.document.visibilityState === "visible" && browser.document.hasFocus()
    : isNative && nativeForeground && native.currentState === "active");
  const owner = open(active);

  function dispose() {
    if (closed) return;
    closed = true;
    const errors: unknown[] = [];
    // Mark inactive before the owner or any removal can synchronously reenter.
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
  try {
    if (browser) {
      browser.window.addEventListener("focus", focus);
      removals.push(() => browser.window.removeEventListener("focus", focus));
      browser.window.addEventListener("blur", blur);
      removals.push(() => browser.window.removeEventListener("blur", blur));
      // Visibility does not erase an independent observed window blur.
      browser.document.addEventListener("visibilitychange", reconcile);
      removals.push(() => browser.document.removeEventListener("visibilitychange", reconcile));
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

/** Native readiness and native-only access do not admit Web at all. */
export function bindNativeDeviceFocus(platform: string, native: NativeState, owner: NativeFocusOwner): () => void {
  if (platform !== "android" && platform !== "ios") return () => {};
  return bindRouteForeground(platform, native, () => {
    const scope = owner.focus(false);
    return {
      sync: () => scope.setActive(true),
      hide: () => scope.setActive(false),
      stop: () => scope.dispose(),
    };
  });
}
