type Subscription = { remove(): void };
type NativeState = {
  readonly currentState: string | null | undefined;
  addEventListener(type: "change", listener: (state: string) => void): Subscription;
  addEventListener(type: "blur" | "focus", listener: () => void): Subscription;
};
type FocusOwner = {
  focus(active: boolean): { setActive(active: boolean): void; dispose(): void };
};

/** Device readiness is actionable only within a focused, interactive native route. */
export function bindNativeDeviceFocus(platform: string, native: NativeState, owner: FocusOwner): () => void {
  if (platform !== "android" && platform !== "ios") return () => {};
  const focus = owner.focus(false);
  const subscriptions: Subscription[] = [];
  let foreground = native.currentState === "active";
  let interactive = true;
  let admitted = false;
  let disposed = false;

  function reconcile() {
    if (admitted && !disposed) focus.setActive(foreground && interactive);
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    focus.dispose();
    for (const subscription of subscriptions) subscription.remove();
  }
  try {
    subscriptions.push(native.addEventListener("change", state => {
      foreground = state === "active";
      reconcile();
    }));
    if (platform === "android") {
      subscriptions.push(native.addEventListener("blur", () => {
        interactive = false;
        reconcile();
      }));
      subscriptions.push(native.addEventListener("focus", () => {
        interactive = true;
        reconcile();
      }));
    }
    admitted = true;
    reconcile();
    return dispose;
  } catch (error) {
    dispose();
    throw error;
  }
}
