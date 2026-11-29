import { DshPublicError, isFavoriteStoreId, parseFavoriteStorePage, parseFavoriteStoreState } from "@bthwani/dsh";
import { discardCustomerResponse, readBoundedCustomerJSON } from "../access/bounded-customer-json.ts";
import { readCustomerAdmission } from "../access/customer-session-transport.web.ts";

const denied = () => new DshPublicError(401, "UNAUTHORIZED");
const invalid = () => new DshPublicError(400, "INVALID_REQUEST");
const unavailable = () => new DshPublicError(503, "OWNER_UNAVAILABLE");
const uncertain = () => new DshPublicError(503, "OPERATION_RESULT_UNKNOWN");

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
  signal: AbortSignal, actor: string | undefined, query: URLSearchParams, method: "GET" | "PUT",
  parse: (value: unknown, current: string) => T,
) {
  signal.throwIfAborted();
  const lifetime = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
  let dispatched = false;
  let interrupt: (() => void) | undefined;
  const stopped = new Promise<never>((_, reject) => {
    interrupt = () => reject(dispatched ? uncertain() : unavailable());
    lifetime.addEventListener("abort", interrupt, { once: true });
  });
  async function run() {
    const before = await verifyFavoriteSession(lifetime, actor);
    lifetime.throwIfAborted();
    dispatched = method === "PUT";
    const reply = await fetch(`/api/customer-auth/favorite-stores?${query.toString()}`, {
      method, credentials: "same-origin", redirect: "error", cache: "no-store", signal: lifetime,
      headers: { "X-Customer-Context": before.actorId },
    });
    try {
      lifetime.throwIfAborted();
      if (reply.headers.get("Cache-Control")?.toLowerCase() !== "no-store") throw unavailable();
      if (reply.status !== 200) throw new DshPublicError(reply.status, "OWNER_UNAVAILABLE");
      const body = await readBoundedCustomerJSON({ headers: reply.headers, body: reply.body, signal: lifetime }, 4096);
      lifetime.throwIfAborted();
      const value = parse(body, before.actorId);
      const current = await verifyFavoriteSession(lifetime, before.actorId);
      const expiresAt = Math.min(Date.parse(before.sessionExpiresAt), Date.parse(current.sessionExpiresAt));
      lifetime.throwIfAborted();
      if (value.actorId !== current.actorId || !(expiresAt > Date.now())) throw denied();
      return { value, expiresAt };
    } finally { discardCustomerResponse(reply); }
  }
  try { return await Promise.race([run(), stopped]); }
  catch (cause) { if (dispatched) throw uncertain(); throw cause; }
  finally { if (interrupt) lifetime.removeEventListener("abort", interrupt); }
}

export function readFavoriteStores(signal: AbortSignal, actor?: string, after?: string) {
  if (after !== undefined && !isFavoriteStoreId(after)) return Promise.reject(invalid());
  return execute(signal, actor, new URLSearchParams(after ? { after } : {}), "GET",
    (value, current) => parseFavoriteStorePage(value, current, after));
}
export function readFavoriteStore(signal: AbortSignal, id: string, actor?: string) {
  if (!isFavoriteStoreId(id)) return Promise.reject(invalid());
  return execute(signal, actor, new URLSearchParams({ storeId: id }), "GET",
    (value, current) => parseFavoriteStoreState(value, current, id));
}
export function writeFavoriteStore(signal: AbortSignal, actor: string, id: string, favorite: boolean) {
  if (!isFavoriteStoreId(id) || typeof favorite !== "boolean" || typeof actor !== "string" || !actor) {
    return Promise.reject(invalid());
  }
  return execute(signal, actor, new URLSearchParams({ storeId: id, favorite: String(favorite) }), "PUT",
    (value, current) => parseFavoriteStoreState(value, current, id, favorite));
}
