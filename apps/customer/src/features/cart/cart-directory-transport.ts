import { type CustomerCartDirectory, DshPublicError, listCurrentCustomerCarts } from "@bthwani/dsh";
import { IdentityClientError } from "@bthwani/identity";
import { isDevice } from "expo-device";
import { Platform } from "react-native";
import { readCustomerAdmission, withVerifiedNativeCustomerRead } from "../access/customer-session-transport";

const unavailable = () => new DshPublicError(503, "OWNER_UNAVAILABLE");
const denied = () => new DshPublicError(401, "UNAUTHORIZED");

function ownerOrigin(): string {
  const identity = process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_IDENTITY_ORIGIN;
  const owner = process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_DSH_ORIGIN;
  if (Platform.OS !== "android" || isDevice !== false || !identity || !owner ||
      !/^http:\/\/10\.0\.2\.2:[1-9][0-9]{0,4}$/.test(identity) ||
      !/^http:\/\/10\.0\.2\.2:[1-9][0-9]{0,4}$/.test(owner)) throw unavailable();
  try {
    const i = new URL(identity), d = new URL(owner);
    if (i.origin === identity && d.origin === owner && i.port !== d.port) return owner;
  } catch { /* Reject malformed configuration. */ }
  throw unavailable();
}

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
    const origin = ownerOrigin();
    const before = await currentSession(signal, actor);
    try {
      const result = await withVerifiedNativeCustomerRead(signal, bearer => {
        signal.throwIfAborted();
        return listCurrentCustomerCarts(origin, bearer, before.actorId, after, signal);
      }, before.actorId);
      signal.throwIfAborted();
      if (result.kind !== "ready") throw result.kind === "signed-out" ? denied() : unavailable();
      const expiresAt = Math.min(Date.parse(before.sessionExpiresAt), result.expiresAt);
      if (result.value.actorId !== before.actorId || !(expiresAt > Date.now())) throw denied();
      return { value: result.value, expiresAt };
    } catch (error) {
      signal.throwIfAborted();
      if ((error instanceof IdentityClientError || error instanceof DshPublicError) &&
          [401, 403].includes(error.status)) throw denied();
      throw error;
    }
  });
}
