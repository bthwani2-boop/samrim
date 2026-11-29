import { type CustomerCartDirectory, DshPublicError, parseCustomerCartDirectory } from "@bthwani/dsh";
import { IdentityClientError } from "@bthwani/identity";
import { discardCustomerResponse, readBoundedCustomerJSON } from "../access/bounded-customer-json.ts";
import { readCustomerAdmission } from "../access/customer-session-transport.web.ts";

const unavailable = () => new DshPublicError(503, "OWNER_UNAVAILABLE");
const denied = () => new DshPublicError(401, "UNAUTHORIZED");

async function withinRead<T>(caller: AbortSignal, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  caller.throwIfAborted();
  const deadline = new AbortController();
  const signal = AbortSignal.any([caller, deadline.signal]);
  let interrupt!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    interrupt = () => reject(signal.reason);
    signal.addEventListener("abort", interrupt, { once: true });
  });
  const timer = setTimeout(() => deadline.abort(unavailable()), 12000);
  try {
    const result = await Promise.race([run(signal), stopped]);
    signal.throwIfAborted();
    return result;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", interrupt);
  }
}

async function currentSession(signal: AbortSignal, expected?: string) {
  signal.throwIfAborted();
  try {
    const state = await readCustomerAdmission(signal);
    signal.throwIfAborted();
    if (!state.enabled) throw unavailable();
    if (state.session?.role !== "customer" ||
        (expected !== undefined && state.session.actorId !== expected) ||
        !(Date.parse(state.session.sessionExpiresAt) > Date.now())) throw denied();
    return state.session;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof IdentityClientError && [401, 403].includes(error.status)) throw denied();
    throw error;
  }
}

export function verifyCartDirectorySession(signal: AbortSignal, actor?: string) {
  return withinRead(signal, current => currentSession(current, actor));
}

export function readVerifiedCartDirectory(caller: AbortSignal, after?: string, actor?: string):
  Promise<{ value: CustomerCartDirectory; expiresAt: number }> {
  return withinRead(caller, async signal => {
    if (after !== undefined && (typeof after !== "string" || !/^[a-z0-9-]{1,64}$/.test(after))) {
      throw new DshPublicError(400, "INVALID_REQUEST");
    }
    const before = await currentSession(signal, actor);
    signal.throwIfAborted();
    const path = "/api/customer-auth/carts" + (after === undefined ? "" : "?after=" + encodeURIComponent(after));
    const reply = await fetch(path, {
      method: "GET", credentials: "same-origin", redirect: "error", cache: "no-store", signal,
      headers: { "X-Customer-Context": encodeURIComponent(before.actorId) },
    });
    try {
      signal.throwIfAborted();
      if (reply.status === 401 || reply.status === 403) throw denied();
      if (reply.status !== 200 || reply.headers.get("Cache-Control")?.toLowerCase() !== "no-store") throw unavailable();
      const body = await readBoundedCustomerJSON({ headers: reply.headers, body: reply.body, signal }, 32768);
      signal.throwIfAborted();
      const value = parseCustomerCartDirectory(body, before.actorId, after);
      const current = await currentSession(signal, before.actorId);
      const expiresAt = Math.min(Date.parse(before.sessionExpiresAt), Date.parse(current.sessionExpiresAt));
      signal.throwIfAborted();
      if (value.actorId !== current.actorId || !(expiresAt > Date.now())) throw denied();
      return { value, expiresAt };
    } finally {
      discardCustomerResponse(reply);
    }
  });
}
