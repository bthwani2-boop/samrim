import { publicStorefrontOfferUrl, publicStorefrontUrl } from "@bthwani/dsh";

export type StoreShareState = "idle" | "verifying" | "handoff" | "copied" | "verification-failed" | "handoff-failed";

type ShareBoundary = Readonly<{
  storeId: string;
  offerId?: string | undefined;
  origin: string;
  visible: () => boolean;
  read: (id: string, signal: AbortSignal) => Promise<Readonly<{ id: string; storeId?: string }>>;
  handoff: (url: string) => Promise<"copied" | "complete">;
  publish: (state: StoreShareState) => void;
}>;
type Attempt = {
  controller: AbortController;
  phase: "verifying" | "handoff";
  concealed: boolean;
};

const readBudget = 12_000;

/** A share can leave the application only after a fresh, visible owner read.
 * Cancellation releases read work even when a transport never settles.
 * An already dispatched platform action is not cancellable: retain its slot
 * until settlement, but never publish its result to a detached screen.
 */
export function createStorefrontShareAction(boundary: ShareBoundary) {
  const url = boundary.offerId === undefined
    ? publicStorefrontUrl(boundary.storeId, boundary.origin)
    : publicStorefrontOfferUrl(boundary.storeId, boundary.offerId, boundary.origin);
  let active: Attempt | undefined;
  let stopped = false;

  function publish(state: StoreShareState) {
    if (!stopped) boundary.publish(state);
  }

  function conceal() {
    if (active?.phase === "handoff") {
      active.concealed = true;
      return;
    }
    const previous = active;
    active = undefined;
    previous?.controller.abort();
    publish("idle");
  }

  async function start() {
    if (stopped || active || !url || !boundary.visible()) return;
    const attempt: Attempt = { controller: new AbortController(), phase: "verifying", concealed: false };
    const signal = attempt.controller.signal;
    active = attempt;
    publish("verifying");
    let interrupt!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      interrupt = () => reject(signal.reason);
      signal.addEventListener("abort", interrupt, { once: true });
    });
    const timer = setTimeout(() => attempt.controller.abort(), readBudget);
    const releaseRead = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", interrupt);
    };
    let final: StoreShareState = "idle";
    try {
      const current = await Promise.race([boundary.read(boundary.storeId, signal), cancelled]);
      if (stopped || active !== attempt || !boundary.visible()) return;
      signal.throwIfAborted();
      if (boundary.offerId === undefined
        ? current.id !== boundary.storeId
        : current.id !== boundary.offerId || current.storeId !== boundary.storeId) {
        throw new Error("Unexpected public destination");
      }
      releaseRead();
      attempt.phase = "handoff";
      publish("handoff");
      const result = await boundary.handoff(url);
      if (result === "copied") final = "copied";
    } catch {
      final = attempt.phase === "verifying" ? "verification-failed" : "handoff-failed";
    } finally {
      releaseRead();
      if (active === attempt) {
        active = undefined;
        publish(attempt.concealed || !boundary.visible() ? "idle" : final);
      }
    }
  }

  return {
    start,
    conceal,
    stop() {
      stopped = true;
      conceal();
    },
  };
}
