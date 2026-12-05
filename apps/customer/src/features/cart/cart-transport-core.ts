import { type CustomerCart, type CustomerCartChange, type CustomerCartMerchandiseEstimate, type CustomerCartResult, DshCartError, isDefinitiveCustomerCartRejection, isPublicId } from "@bthwani/dsh";
import { IdentityClientError, identitySessionExpiryMilliseconds, type VerifiedIdentitySession } from "@bthwani/identity";
import type { MutationRecoveryPort } from "../mutation-recovery/recovery-core.ts";
import { createCartRecovery } from "./cart-session.ts";

type CartSession = VerifiedIdentitySession & { familyId?: string };
type CartContext = Readonly<{ actorId: string; familyId: string | undefined }>;
type Admission = (signal: AbortSignal, expected?: CartContext, renew?: boolean) => Promise<{ enabled: boolean; session: CartSession | null }>;
function context(session: CartSession): CartContext {
  return Object.freeze({ actorId: session.actorId, familyId: session.familyId });
}
type Denied = { kind: "signed-out" | "unavailable" };
type VerifiedRead<T> = { kind: "ready"; value: T; expiresAt: number; familyId?: string } | Denied;
export type CartReadState = { kind: "ready"; cart: CustomerCart; expiresAt: number; familyId?: string; pending?: CustomerCartChange } | Denied;
export type MerchandiseEstimateReadState = { kind: "ready"; estimate: CustomerCartMerchandiseEstimate; expiresAt: number } | Denied;
type VerifiedCartResult = CustomerCartResult & { expiresAt: number; familyId?: string };
type OwnerReceipt<T> = { value: T; expiresAt: number };
type Boundary = {
  admit: Admission;
  cart: (store: string, actor: string, signal: AbortSignal, session: CartSession) => Promise<OwnerReceipt<CustomerCart>>;
  estimate: (store: string, actor: string, version: number, signal: AbortSignal, session: CartSession) => Promise<OwnerReceipt<CustomerCartMerchandiseEstimate>>;
  replace: (store: string, actor: string, change: CustomerCartChange, signal: AbortSignal, dispatch: () => void, session: CartSession) => Promise<OwnerReceipt<CustomerCartResult>>;
};

const unavailable = () => new DshCartError(503, "OWNER_UNAVAILABLE");
const invalid = () => new DshCartError(400, "INVALID_REQUEST");
const denied = () => new DshCartError(401, "UNAUTHORIZED");
const unknown = () => new DshCartError(503, "OPERATION_RESULT_UNKNOWN");

function expiry(session: VerifiedIdentitySession): number {
  return identitySessionExpiryMilliseconds(session.sessionExpiresAt) ?? 0;
}

function admittedExpiry(before: CartSession, after: CartSession): number {
  const expiresAt = Math.min(expiry(before), expiry(after));
  if (before.familyId !== after.familyId || expiresAt <= Date.now()) throw denied();
  return expiresAt;
}

async function current(admit: Admission, signal: AbortSignal, expected?: CartContext, renew = false) {
  signal.throwIfAborted();
  let state: Awaited<ReturnType<Admission>>;
  try { state = await admit(signal, expected, renew); }
  catch (error) {
    signal.throwIfAborted();
    if (error instanceof IdentityClientError &&
        ((error.status === 401 && error.code === "UNAUTHORIZED") || (error.status === 403 && error.code === "FORBIDDEN") ||
         (error.status === 409 && error.code === "SESSION_CONTEXT_CHANGED"))) throw denied();
    throw unavailable();
  }
  signal.throwIfAborted();
  if (!state.enabled) throw unavailable();
  // Undefined is the native/transition context, not a wildcard permitting
  // an observed browser family to replace the one that initiated the view.
  if (state.session?.role !== "customer" ||
      (expected !== undefined && (state.session.actorId !== expected.actorId || state.session.familyId !== expected.familyId)) ||
      expiry(state.session) <= Date.now()) throw denied();
  return state.session;
}

// One bounded lifetime through admission, exchange and owner readback. A lost
// result after a command dispatch is never converted to a definitive failure.
async function run<T>(caller: AbortSignal, write: boolean,
  operation: (signal: AbortSignal, dispatch: () => void) => Promise<T>): Promise<T> {
  caller.throwIfAborted();
  const deadline = new AbortController();
  const cutoff = performance.now() + 15000;
  const signal = AbortSignal.any([caller, deadline.signal]);
  const check = () => {
    if (performance.now() >= cutoff) deadline.abort();
    signal.throwIfAborted();
  };
  const timer = setTimeout(() => deadline.abort(), 15000);
  let dispatched = false;
  let interrupt!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    interrupt = () => reject(dispatched ? unknown() : unavailable());
    signal.addEventListener("abort", interrupt, { once: true });
  });
  try {
    const value = await Promise.race([operation(signal, () => {
      check(); dispatched = write;
    }), stopped]);
    check();
    return value;
  } catch (error) {
    if (performance.now() >= cutoff) deadline.abort();
    if (dispatched && (signal.aborted || !isDefinitiveCustomerCartRejection(error))) throw unknown();
    if (error instanceof DshCartError) throw error;
    throw unavailable();
  } finally { clearTimeout(timer); signal.removeEventListener("abort", interrupt); }
}

// Commerce refusal is not Identity refusal. Reverify the admitted actor after
// every completed exchange, including failure, before exposing any read state.
async function verifiedRead<T extends { actorId: string }>(admit: Admission, caller: AbortSignal,
  exchange: (actor: string, signal: AbortSignal, session: CartSession) => Promise<OwnerReceipt<T>>, expected?: CartContext): Promise<VerifiedRead<T>> {
  try {
    return await run(caller, false, async signal => {
      const before = await current(admit, signal, expected, true);
      let receipt: OwnerReceipt<T> | null = null;
      try { receipt = await exchange(before.actorId, signal, before); }
      catch { /* Owner failure is unavailable unless Identity independently denies admission. */ }
      const after = await current(admit, signal, context(before));
      const sessionExpiry = admittedExpiry(before, after);
      if (receipt === null || receipt.value.actorId !== after.actorId || !Number.isFinite(receipt.expiresAt)) throw unavailable();
      const expiresAt = Math.min(sessionExpiry, receipt.expiresAt);
      if (expiresAt <= Date.now()) throw denied();
      return { kind: "ready", value: receipt.value, expiresAt, ...(before.familyId ? { familyId: before.familyId } : {}) };
    });
  } catch (error) {
    return { kind: !caller.aborted && error instanceof DshCartError && error.status === 401 &&
      error.code === "UNAUTHORIZED" ? "signed-out" : "unavailable" };
  }
}

export function createCartTransport(boundary: Boundary, port: MutationRecoveryPort) {
  const recovery = createCartRecovery(port);
  async function readVerifiedCart(store: string, caller: AbortSignal): Promise<CartReadState> {
    if (!isPublicId(store)) return { kind: "unavailable" };
    const result = await verifiedRead(boundary.admit, caller, (actor, signal, session) =>
      recovery.read(actor, store, signal, async pending => {
        const { value: cart, expiresAt } = await boundary.cart(store, actor, signal, session);
        if (cart.actorId !== actor || cart.storeId !== store) throw unavailable();
        return { value: { actorId: cart.actorId, cart, pending }, expiresAt };
      }));
    if (result.kind !== "ready") return result;
    return { kind: "ready", cart: result.value.cart, expiresAt: result.expiresAt,
      ...(result.familyId ? { familyId: result.familyId } : {}),
      ...(result.value.pending ? { pending: result.value.pending } : {}) };
  }
  async function readVerifiedCartMerchandiseEstimate(store: string, version: number, actor: string,
    caller: AbortSignal, familyId: string | undefined): Promise<MerchandiseEstimateReadState> {
    if (!isPublicId(store) || !Number.isSafeInteger(version) || version < 0) return { kind: "unavailable" };
    const result = await verifiedRead(boundary.admit, caller,
      (admitted, signal, session) => boundary.estimate(store, admitted, version, signal, session), Object.freeze({ actorId: actor, familyId }));
    return result.kind === "ready" ? { kind: "ready", estimate: result.value, expiresAt: result.expiresAt } : result;
  }
  async function replaceVerifiedCart(store: string, input: CustomerCartChange, actor: string, caller: AbortSignal, familyId: string | undefined): Promise<VerifiedCartResult> {
    if (!isPublicId(store)) throw invalid();
    return run(caller, true, async (signal, dispatch) => {
      const before = await current(boundary.admit, signal, Object.freeze({ actorId: actor, familyId }), true);
      return recovery.send(actor, store, input, signal, async (admitted, markDispatched) => {
        // Admission can expire while waiting for another tab or the platform
        // store. The owner adapter independently revalidates before sending.
        if (expiry(before) <= Date.now()) throw denied();
        const send = () => { dispatch(); markDispatched(); };
        let outcome: { value: OwnerReceipt<CustomerCartResult>; error: null } | { value: null; error: unknown };
        try { outcome = { value: await boundary.replace(store, actor, admitted, signal, send, before), error: null }; }
        catch (error) { outcome = { value: null, error }; }
        const after = await current(boundary.admit, signal, context(before));
        const sessionExpiry = admittedExpiry(before, after);
        if (outcome.value === null) throw outcome.error;
        const { value, expiresAt: ownerExpiry } = outcome.value;
        if (value.cart.actorId !== after.actorId || value.cart.storeId !== store || !Number.isFinite(ownerExpiry)) throw unavailable();
        const expiresAt = Math.min(sessionExpiry, ownerExpiry);
        if (expiresAt <= Date.now()) throw denied();
        return { ...value, expiresAt, ...(before.familyId ? { familyId: before.familyId } : {}) };
      });
    });
  }
  return { readVerifiedCart, readVerifiedCartMerchandiseEstimate, replaceVerifiedCart };
}
