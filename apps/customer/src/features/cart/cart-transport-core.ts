import {
  type CustomerCart, type CustomerCartChange, type CustomerCartMerchandiseEstimate, type CustomerCartResult,
  DshCartError, isCustomerCartStoreId, isDefinitiveCustomerCartRejection,
} from "@bthwani/dsh";
import { IdentityClientError, type VerifiedIdentitySession } from "@bthwani/identity";
import { withPendingCartChange } from "./cart-session.ts";

type Admission = (signal: AbortSignal) => Promise<{ enabled: boolean; session: VerifiedIdentitySession | null }>;
type Denied = { kind: "signed-out" | "unavailable" };
export type CartReadState = { kind: "ready"; cart: CustomerCart } | Denied;
export type MerchandiseEstimateReadState = { kind: "ready"; estimate: CustomerCartMerchandiseEstimate } | Denied;
type Boundary = {
  admit: Admission;
  cart: (store: string, actor: string, signal: AbortSignal) => Promise<CustomerCart>;
  estimate: (store: string, actor: string, version: number, signal: AbortSignal) => Promise<CustomerCartMerchandiseEstimate>;
  replace: (store: string, actor: string, change: CustomerCartChange, signal: AbortSignal, dispatch: () => void) => Promise<CustomerCartResult>;
};

const unavailable = () => new DshCartError(503, "OWNER_UNAVAILABLE");
const invalid = () => new DshCartError(400, "INVALID_REQUEST");
const denied = () => new DshCartError(401, "UNAUTHORIZED");
const unknown = () => new DshCartError(503, "OPERATION_RESULT_UNKNOWN");

async function current(admit: Admission, signal: AbortSignal, expected?: string) {
  signal.throwIfAborted();
  const state = await admit(signal);
  signal.throwIfAborted();
  if (!state.enabled) throw unavailable();
  if (state.session?.role !== "customer" || (expected !== undefined && state.session.actorId !== expected) ||
      !(Date.parse(state.session.sessionExpiresAt) > Date.now())) throw denied();
  return state.session;
}

// One bounded lifetime through admission, exchange and owner readback. A lost
// result after a command dispatch is never converted to a definitive failure.
async function run<T>(caller: AbortSignal, write: boolean,
  operation: (signal: AbortSignal, dispatch: () => void) => Promise<T>): Promise<T> {
  caller.throwIfAborted();
  const signal = AbortSignal.any([caller, AbortSignal.timeout(15000)]);
  let dispatched = false;
  let interrupt!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    interrupt = () => reject(dispatched ? unknown() : unavailable());
    signal.addEventListener("abort", interrupt, { once: true });
  });
  try {
    const value = await Promise.race([operation(signal, () => {
      signal.throwIfAborted(); dispatched = write;
    }), stopped]);
    signal.throwIfAborted();
    return value;
  } catch (error) {
    if (dispatched && (signal.aborted || !isDefinitiveCustomerCartRejection(error))) throw unknown();
    if (error instanceof DshCartError) throw error;
    if (error instanceof IdentityClientError && [401, 403].includes(error.status)) throw denied();
    throw unavailable();
  } finally { signal.removeEventListener("abort", interrupt); }
}
function readFailure(error: unknown): Denied {
  return { kind: error instanceof DshCartError && [401, 403].includes(error.status) ? "signed-out" : "unavailable" };
}

export function createCartTransport(boundary: Boundary) {
  async function readVerifiedCart(store: string, caller: AbortSignal): Promise<CartReadState> {
    if (!isCustomerCartStoreId(store)) return { kind: "unavailable" };
    try {
      return await run(caller, false, async signal => {
        const before = await current(boundary.admit, signal);
        const cart = await boundary.cart(store, before.actorId, signal);
        const after = await current(boundary.admit, signal, before.actorId);
        if (cart.actorId !== after.actorId || !(Date.parse(before.sessionExpiresAt) > Date.now())) throw denied();
        return { kind: "ready", cart };
      });
    } catch (error) { return readFailure(error); }
  }
  async function readVerifiedCartMerchandiseEstimate(store: string, version: number, actor: string,
    caller: AbortSignal): Promise<MerchandiseEstimateReadState> {
    if (!isCustomerCartStoreId(store) || !Number.isSafeInteger(version) || version < 0) return { kind: "unavailable" };
    try {
      return await run(caller, false, async signal => {
        const before = await current(boundary.admit, signal, actor);
        const estimate = await boundary.estimate(store, actor, version, signal);
        const after = await current(boundary.admit, signal, actor);
        if (estimate.actorId !== after.actorId || !(Date.parse(before.sessionExpiresAt) > Date.now())) throw denied();
        return { kind: "ready", estimate };
      });
    } catch (error) { return readFailure(error); }
  }
  async function replaceVerifiedCart(store: string, input: CustomerCartChange, actor: string, caller: AbortSignal): Promise<CustomerCartResult> {
    if (!isCustomerCartStoreId(store)) throw invalid();
    return withPendingCartChange(actor, store, input, (admitted, markDispatched) => run(caller, true, async (signal, dispatch) => {
      const before = await current(boundary.admit, signal, actor);
      const send = () => { dispatch(); markDispatched(); };
      let outcome: { value: CustomerCartResult; error: null } | { value: null; error: unknown };
      try { outcome = { value: await boundary.replace(store, actor, admitted, signal, send), error: null }; }
      catch (error) { outcome = { value: null, error }; }
      const after = await current(boundary.admit, signal, actor);
      if (!(Date.parse(before.sessionExpiresAt) > Date.now())) throw denied();
      if (outcome.value === null) throw outcome.error;
      if (outcome.value.cart.actorId !== after.actorId) throw denied();
      return outcome.value;
    }));
  }
  return { readVerifiedCart, readVerifiedCartMerchandiseEstimate, replaceVerifiedCart };
}
