import { publicStorefrontOfferUrl, publicStorefrontUrl } from "@bthwani/dsh";
import { runCustomerOwnerOperation } from "../access/owner-operation-lifetime.ts";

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

/** The existing Customer exchange owner admits the public receipt and the
 * synchronous transition to a platform handoff. The platform operation is
 * not a cancellable read: its exclusive slot survives until settlement. */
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

  async function start() {
    if (stopped || active || !url || !boundary.visible()) return;
    const attempt: Attempt = {
      controller: new AbortController(),
      phase: "verifying",
      concealed: false,
    };
    active = attempt;
    let final: StoreShareState = "idle";
    let dispatched: Promise<StoreShareState> | undefined;
    try {
      await runCustomerOwnerOperation<void>(attempt.controller.signal, readBudget, async (signal, check) => {
        boundary.publish("verifying");
        if (!current(attempt)) return;
        check();
        const receipt = await boundary.read(boundary.storeId, signal);
        check();
        if (!current(attempt)) return;
        if (boundary.offerId === undefined
          ? receipt.id !== boundary.storeId
          : receipt.id !== boundary.offerId || receipt.storeId !== boundary.storeId) {
          throw new Error("Unexpected public destination");
        }

        boundary.publish("handoff");
        if (!current(attempt)) return;
        check();
        // Reserve before the external call. The exchange deadline must not
        // release a handoff that cannot be cancelled by an AbortSignal.
        attempt.phase = "handoff";
        dispatched = (async (): Promise<StoreShareState> => {
          try { return await boundary.handoff(url) === "copied" ? "copied" : "idle"; }
          catch { return "handoff-failed"; }
        })();
      }, cause => { throw cause; });
    } catch {
      final = attempt.phase === "verifying" ? "verification-failed" : "handoff-failed";
    } finally {
      if (dispatched) final = await dispatched;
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
