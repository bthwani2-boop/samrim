import {
  DshPublicError, getCustomerFavoriteStore, isFavoriteStoreId, listCustomerFavoriteStores, setCustomerFavoriteStore,
} from "@bthwani/dsh";
import { isDevice } from "expo-device";
import { Platform } from "react-native";
import { readCustomerAdmission, withVerifiedNativeCustomerRead } from "../access/customer-session-transport";

const denied = () => new DshPublicError(401, "UNAUTHORIZED");
const invalid = () => new DshPublicError(400, "INVALID_REQUEST");
const unavailable = () => new DshPublicError(503, "OWNER_UNAVAILABLE");
const uncertain = () => new DshPublicError(503, "OPERATION_RESULT_UNKNOWN");

function origin() {
  const identity = process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_IDENTITY_ORIGIN;
  const dsh = process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_DSH_ORIGIN;
  if (Platform.OS !== "android" || isDevice !== false || !identity || !dsh ||
    !/^http:\/\/10\.0\.2\.2:[1-9][0-9]{0,4}$/.test(identity) ||
    !/^http:\/\/10\.0\.2\.2:[1-9][0-9]{0,4}$/.test(dsh)) throw unavailable();
  try {
    const i = new URL(identity), d = new URL(dsh);
    if (i.origin === identity && d.origin === dsh && i.port !== d.port) return dsh;
  } catch { /* Reject malformed configuration. */ }
  throw unavailable();
}

export async function verifyFavoriteSession(signal: AbortSignal, actor?: string) {
  signal.throwIfAborted();
  const state = await readCustomerAdmission(signal);
  signal.throwIfAborted();
  if (!state.enabled) throw unavailable();
  if (state.session?.role !== "customer" ||
    (actor !== undefined && actor !== state.session.actorId) ||
    !(Date.parse(state.session.sessionExpiresAt) > Date.now())) throw denied();
  return state.session;
}

async function execute<T extends { actorId: string }>(
  signal: AbortSignal, expected: string | undefined, mutation: boolean,
  operation: (owner: string, bearer: string, actor: string, lifetime: AbortSignal) => Promise<T>,
) {
  signal.throwIfAborted();
  const owner = origin();
  const lifetime = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
  let dispatched = false;
  let interrupt: (() => void) | undefined;
  const stopped = new Promise<never>((_, reject) => {
    interrupt = () => reject(dispatched ? uncertain() : unavailable());
    lifetime.addEventListener("abort", interrupt, { once: true });
  });
  async function run() {
    const before = await verifyFavoriteSession(lifetime, expected);
    const result = await withVerifiedNativeCustomerRead(lifetime, bearer => {
      lifetime.throwIfAborted();
      dispatched = mutation;
      return operation(owner, bearer, before.actorId, lifetime);
    }, before.actorId);
    lifetime.throwIfAborted();
    if (result.kind !== "ready") throw result.kind === "signed-out" ? denied() : unavailable();
    return { value: result.value, expiresAt: result.expiresAt };
  }
  try { return await Promise.race([run(), stopped]); }
  catch (cause) { if (dispatched) throw uncertain(); throw cause; }
  finally { if (interrupt) lifetime.removeEventListener("abort", interrupt); }
}

export function readFavoriteStores(signal: AbortSignal, actor?: string, after?: string) {
  if (after !== undefined && !isFavoriteStoreId(after)) return Promise.reject(invalid());
  return execute(signal, actor, false, (owner, bearer, current, lifetime) =>
    listCustomerFavoriteStores(owner, bearer, current, after, lifetime));
}
export function readFavoriteStore(signal: AbortSignal, id: string, actor?: string) {
  if (!isFavoriteStoreId(id)) return Promise.reject(invalid());
  return execute(signal, actor, false, (owner, bearer, current, lifetime) =>
    getCustomerFavoriteStore(owner, bearer, current, id, lifetime));
}
export function writeFavoriteStore(signal: AbortSignal, actor: string, id: string, favorite: boolean) {
  if (!isFavoriteStoreId(id) || typeof favorite !== "boolean" || typeof actor !== "string" || !actor) {
    return Promise.reject(invalid());
  }
  return execute(signal, actor, true, (owner, bearer, current, lifetime) =>
    setCustomerFavoriteStore(owner, bearer, current, id, favorite, lifetime));
}
