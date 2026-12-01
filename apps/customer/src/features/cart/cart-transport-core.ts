import {
  type CustomerCart, type CustomerCartChange, type CustomerCartMerchandiseEstimate, type CustomerCartResult,
  DshCartError, isCustomerCartStoreId, isDefinitiveCustomerCartRejection,
} from "@bthwani/dsh";
import { IdentityClientError, identitySessionExpiryMilliseconds, type VerifiedIdentitySession } from "@bthwani/identity";
import { withPendingCartChange } from "./cart-session.ts";

type Admission = (signal: AbortSignal) => Promise<{ enabled: boolean; session: VerifiedIdentitySession | null }>;
type Denied = { kind: "signed-out" | "unavailable" };
type VerifiedRead<T> = { kind: "ready"; value: T; expiresAt: number } | Denied;
export type CartReadState = { kind: "ready"; cart: CustomerCart; expiresAt: number } | Denied;
export type MerchandiseEstimateReadState = { kind: "ready"; estimate: CustomerCartMerchandiseEstimate; expiresAt: number } | Denied;
type VerifiedCartResult = CustomerCartResult & { expiresAt: number };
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

function expiry(session: VerifiedIdentitySession): number {
  return identitySessionExpiryMilliseconds(session.sessionExpiresAt) ?? 0;
}

function admittedExpiry(before: VerifiedIdentitySession, after: VerifiedIdentitySession): number {
  const expiresAt = Math.min(expiry(before), expiry(after));
  if (expiresAt <= Date.now()) throw denied();
  return expiresAt;
}

async function current(admit: Admission, signal: AbortSignal, expected?: string) {
  signal.throwIfAborted();
  let state: Awaited<ReturnType<Admission>>;
  try { state = await admit(signal); }
  catch (error) {
    signal.throwIfAborted();
    if (error instanceof IdentityClientError &&
        ((error.status === 401 && error.code === "UNAUTHORIZED") || (error.status === 403 && error.code === "FORBIDDEN"))) throw denied();
    throw unavailable();
  }
  signal.throwIfAborted();
  if (!state.enabled) throw unavailable();
  if (state.session?.role !== "customer" || (expected !== undefined && state.session.actorId !== expected) ||
      expiry(state.session) <= Date.now()) throw denied();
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
    throw unavailable();
  } finally { signal.removeEventListener("abort", interrupt); }
}

// Commerce refusal is not Identity refusal. Reverify the admitted actor after
// every completed exchange, including failure, before exposing any read state.
async function verifiedRead<T extends { actorId: string }>(admit: Admission, caller: AbortSignal,
  exchange: (actor: string, signal: AbortSignal) => Promise<T>, expected?: string): Promise<VerifiedRead<T>> {
  try {
    return await run(caller, false, async signal => {
      const before = await current(admit, signal, expected);
      let value: T | null = null;
      try { value = await exchange(before.actorId, signal); }
      catch { /* Owner failure is unavailable unless Identity independently denies admission. */ }
      const after = await current(admit, signal, before.actorId);
      const expiresAt = admittedExpiry(before, after);
      if (value === null || value.actorId !== after.actorId) throw unavailable();
      return { kind: "ready", value, expiresAt };
    });
  } catch (error) {
    return { kind: !caller.aborted && error instanceof DshCartError && error.status === 401 &&
      error.code === "UNAUTHORIZED" ? "signed-out" : "unavailable" };
  }
}

export function createCartTransport(boundary: Boundary) {
  async function readVerifiedCart(store: string, caller: AbortSignal): Promise<CartReadState> {
    if (!isCustomerCartStoreId(store)) return { kind: "unavailable" };
    const result = await verifiedRead(boundary.admit, caller, (actor, signal) => boundary.cart(store, actor, signal));
    return result.kind === "ready" ? { kind: "ready", cart: result.value, expiresAt: result.expiresAt } : result;
  }
  async function readVerifiedCartMerchandiseEstimate(store: string, version: number, actor: string,
    caller: AbortSignal): Promise<MerchandiseEstimateReadState> {
    if (!isCustomerCartStoreId(store) || !Number.isSafeInteger(version) || version < 0) return { kind: "unavailable" };
    const result = await verifiedRead(boundary.admit, caller,
      (admitted, signal) => boundary.estimate(store, admitted, version, signal), actor);
    return result.kind === "ready" ? { kind: "ready", estimate: result.value, expiresAt: result.expiresAt } : result;
  }
  async function replaceVerifiedCart(store: string, input: CustomerCartChange, actor: string, caller: AbortSignal): Promise<VerifiedCartResult> {
    if (!isCustomerCartStoreId(store)) throw invalid();
    return withPendingCartChange(actor, store, input, (admitted, markDispatched) => run(caller, true, async (signal, dispatch) => {
      const before = await current(boundary.admit, signal, actor);
      const send = () => { dispatch(); markDispatched(); };
      let outcome: { value: CustomerCartResult; error: null } | { value: null; error: unknown };
      try { outcome = { value: await boundary.replace(store, actor, admitted, signal, send), error: null }; }
      catch (error) { outcome = { value: null, error }; }
      const after = await current(boundary.admit, signal, actor);
      const expiresAt = admittedExpiry(before, after);
      if (outcome.value === null) throw outcome.error;
      if (outcome.value.cart.actorId !== after.actorId) throw unavailable();
      return { ...outcome.value, expiresAt };
    }));
  }
  return { readVerifiedCart, readVerifiedCartMerchandiseEstimate, replaceVerifiedCart };
}
