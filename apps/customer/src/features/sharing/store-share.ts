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
  expiresAt: number;
  phase: "verifying" | "handoff";
  concealed: boolean;
};

const readBudget = 12_000;

/** A share requires a fresh owner receipt within the visible action's
 * monotonic budget. Timers interrupt pending work, but are not proof that
 * a ready receipt arrived before expiry. A dispatched platform handoff
 * cannot be cancelled; retain its exclusive slot until settlement.
 */
export function createStorefrontShareAction(boundary: ShareBoundary) {
  const url = boundary.offerId === undefined
    ? publicStorefrontUrl(boundary.storeId, boundary.origin)
    : publicStorefrontOfferUrl(boundary.storeId, boundary.offerId, boundary.origin);
  let active: Attempt | undefined;
  let stopped = false;

  function current(attempt: Attempt): boolean {
    return !stopped && active === attempt && !attempt.concealed && boundary.visible();
  }

  function conceal() {
    if (active?.phase === "handoff") {
      active.concealed = true;
      return;
    }
    const previous = active;
    active = undefined;
    previous?.controller.abort();
    if (!stopped) boundary.publish("idle");
  }

  function verifyDeadline(attempt: Attempt) {
    if (performance.now() >= attempt.expiresAt) attempt.controller.abort();
    attempt.controller.signal.throwIfAborted();
  }

  async function start() {
    if (stopped || active || !url || !boundary.visible()) return;
    const attempt: Attempt = {
      controller: new AbortController(),
      expiresAt: performance.now() + readBudget,
      phase: "verifying",
      concealed: false,
    };
    const signal = attempt.controller.signal;
    active = attempt;
    let final: StoreShareState = "idle";
    try {
      boundary.publish("verifying");
      if (!current(attempt)) return;
      verifyDeadline(attempt);

      let interrupt!: () => void;
      const cancelled = new Promise<never>((_, reject) => {
        interrupt = () => reject(signal.reason);
        signal.addEventListener("abort", interrupt, { once: true });
      });
      const timer = setTimeout(() => attempt.controller.abort(), Math.max(0, Math.ceil(attempt.expiresAt - performance.now())));
      let receipt: Awaited<ReturnType<ShareBoundary["read"]>>;
      try {
        receipt = await Promise.race([boundary.read(boundary.storeId, signal), cancelled]);
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", interrupt);
      }

      if (!current(attempt)) return;
      verifyDeadline(attempt);
      if (boundary.offerId === undefined
        ? receipt.id !== boundary.storeId
        : receipt.id !== boundary.offerId || receipt.storeId !== boundary.storeId) {
        throw new Error("Unexpected public destination");
      }

      boundary.publish("handoff");
      if (!current(attempt)) return;
      verifyDeadline(attempt);
      attempt.phase = "handoff";
      if (await boundary.handoff(url) === "copied") final = "copied";
    } catch {
      final = attempt.phase === "verifying" ? "verification-failed" : "handoff-failed";
    } finally {
      if (active === attempt) {
        const attached = current(attempt);
        active = undefined;
        if (!stopped) boundary.publish(attached ? final : "idle");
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
