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
  let closed = false;
  let interactive = platform === "web" ? browser?.document.hasFocus() === true : native.currentState === "active";
  const active = () => !closed && interactive && (platform === "web"
    ? browser !== null && browser.document.visibilityState === "visible" && browser.document.hasFocus()
    : native.currentState === "active");
  const owner = open(active);
  const removals: (() => void)[] = [];
  function reconcile() {
    if (closed) return;
    if (active()) owner.sync();
    else owner.hide();
  }
  function blur() {
    interactive = false;
    reconcile();
  }
  function dispose() {
    if (closed) return;
    closed = true;
    for (const remove of removals) remove();
    owner.stop();
  }
  try {
    if (browser) {
      const focus = () => {
        interactive = browser.document.hasFocus();
        reconcile();
      };
      browser.window.addEventListener("focus", focus);
      removals.push(() => browser.window.removeEventListener("focus", focus));
      browser.window.addEventListener("blur", blur);
      removals.push(() => browser.window.removeEventListener("blur", blur));
      browser.document.addEventListener("visibilitychange", focus);
      removals.push(() => browser.document.removeEventListener("visibilitychange", focus));
    } else if (platform !== "web") {
      const change = native.addEventListener("change", status => {
        interactive = status === "active";
        reconcile();
      });
      removals.push(() => change.remove());
      if (platform === "android") {
        const unfocus = native.addEventListener("blur", blur);
        removals.push(() => unfocus.remove());
        const focus = native.addEventListener("focus", () => {
          interactive = native.currentState === "active";
          reconcile();
        });
        removals.push(() => focus.remove());
      }
    }
    reconcile();
    return dispose;
  } catch (error) {
    dispose();
    throw error;
  }
}
