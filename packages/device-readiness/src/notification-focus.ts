type Subscription = { remove(): void };
type NativeState = {
  readonly currentState: string | null | undefined;
  addEventListener(type: "change", listener: (state: string) => void): Subscription;
  addEventListener(type: "blur" | "focus", listener: () => void): Subscription;
};
type FocusOwner = {
  focus(active: boolean): { setActive(active: boolean): void; dispose(): void };
};

/** Native permission facts are actionable only while the focused route is interactive. */
export function bindDeviceNotificationFocus(platform: string, native: NativeState, owner: FocusOwner): () => void {
  if (platform !== "android" && platform !== "ios") return () => {};
  const focus = owner.focus(native.currentState === "active");
  const subscriptions: Subscription[] = [];
  function dispose() {
    for (const subscription of subscriptions.splice(0)) subscription.remove();
    focus.dispose();
  }
  try {
    subscriptions.push(native.addEventListener("change", state => focus.setActive(state === "active")));
    if (platform === "android") {
      subscriptions.push(native.addEventListener("blur", () => focus.setActive(false)));
      subscriptions.push(native.addEventListener("focus", () => focus.setActive(native.currentState === "active")));
    }
    return dispose;
  } catch (error) {
    dispose();
    throw error;
  }
}
