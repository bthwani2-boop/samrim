import type { AppState } from "react-native";

type NativeState = Pick<typeof AppState, "currentState" | "addEventListener">;
type ForegroundOwner = Readonly<{ sync: () => void; hide: () => void; stop: () => void }>;

/** Bind a focused route to the actual platform interaction boundary.
 * The feature owns its data, cancellation and receipt expiry; this owns
 * visibility, focus, and subscription lifetime only.
 */
export function bindCustomerForeground(
  platform: string, native: NativeState, open: (active: () => boolean) => ForegroundOwner,
): () => void {
  const browser = platform === "web" && typeof window !== "undefined" && typeof document !== "undefined"
    ? { window, document } : null;
  let admitted = false;
  let closed = false;
  let nativeForeground = native.currentState === "active";
  // On Android, application state and window interaction are independent:
  // an active-state event never cancels an observed blur.
  let interactive = platform === "web" ? browser?.document.hasFocus() === true : true;
  const active = () => admitted && !closed && interactive && (platform === "web"
    ? browser !== null && browser.document.visibilityState === "visible" && browser.document.hasFocus()
    : nativeForeground && native.currentState === "active");
  const owner = open(active);
  const removals: (() => void)[] = [];

  function reconcile() {
    if (!admitted || closed) return;
    if (active()) owner.sync();
    else owner.hide();
  }
  function blur() {
    interactive = false;
    reconcile();
  }
  function focus() {
    interactive = browser ? browser.document.hasFocus() : true;
    reconcile();
  }
  function dispose() {
    if (closed) return;
    closed = true;
    try {
      for (const remove of removals) remove();
    } finally {
      owner.stop();
    }
  }

  try {
    if (browser) {
      browser.window.addEventListener("focus", focus);
      removals.push(() => browser.window.removeEventListener("focus", focus));
      browser.window.addEventListener("blur", blur);
      removals.push(() => browser.window.removeEventListener("blur", blur));
      browser.document.addEventListener("visibilitychange", focus);
      removals.push(() => browser.document.removeEventListener("visibilitychange", focus));
    } else if (platform !== "web") {
      const change = native.addEventListener("change", status => {
        nativeForeground = status === "active";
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
    // No owner work may start until every required subscription is admitted.
    admitted = true;
    reconcile();
    return dispose;
  } catch (error) {
    dispose();
    throw error;
  }
}
