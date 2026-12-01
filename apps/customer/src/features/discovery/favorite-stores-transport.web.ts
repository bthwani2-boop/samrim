import { isFavoriteStoreId, parseFavoriteStorePage, parseFavoriteStoreState } from "@bthwani/dsh";
import { discardResponse, readBoundedJSON } from "@bthwani/http-json";
import { readCustomerAdmission } from "../access/customer-session-transport.web.ts";
import { favoriteDenied, favoriteInvalid, favoriteUnavailable, runFavoriteOperation, verifyFavoriteActor } from "./favorite-stores-session.ts";

export function verifyFavoriteSession(signal: AbortSignal, actor?: string) {
  return runFavoriteOperation(signal, false, lifetime => verifyFavoriteActor(readCustomerAdmission, lifetime, actor));
}

function execute<T extends { actorId: string }>(
  signal: AbortSignal, actor: string | undefined, query: URLSearchParams, method: "GET" | "PUT",
  parse: (value: unknown, current: string) => T,
) {
  return runFavoriteOperation(signal, method === "PUT", async (lifetime, dispatch) => {
    const before = await verifyFavoriteActor(readCustomerAdmission, lifetime, actor);
    dispatch();
    let value: T | undefined;
    try {
      const reply = await fetch(`/api/customer-auth/favorite-stores?${query.toString()}`, {
        method, credentials: "same-origin", redirect: "error", cache: "no-store", signal: lifetime,
        headers: { "X-Customer-Context": encodeURIComponent(before.actorId) },
      });
      try {
        lifetime.throwIfAborted();
        if (reply.status === 200 && reply.headers.get("Cache-Control")?.toLowerCase() === "no-store") {
          const body = await readBoundedJSON(reply, { direction: "response", signal: lifetime, maxBytes: 4096, timeoutMs: 2000 });
          lifetime.throwIfAborted();
          value = parse(body, before.actorId);
        }
      } finally { discardResponse(reply); }
    } catch { lifetime.throwIfAborted(); }
    const current = await verifyFavoriteActor(readCustomerAdmission, lifetime, before.actorId);
    const expiresAt = Math.min(Date.parse(before.sessionExpiresAt), Date.parse(current.sessionExpiresAt));
    lifetime.throwIfAborted();
    if (!(expiresAt > Date.now())) throw favoriteDenied();
    if (!value || value.actorId !== current.actorId) throw favoriteUnavailable();
    return { value, expiresAt };
  });
}

export function readFavoriteStores(signal: AbortSignal, actor?: string, after?: string) {
  if (after !== undefined && !isFavoriteStoreId(after)) return Promise.reject(favoriteInvalid());
  return execute(signal, actor, new URLSearchParams(after ? { after } : {}), "GET",
    (value, current) => parseFavoriteStorePage(value, current, after));
}
export function readFavoriteStore(signal: AbortSignal, id: string, actor?: string) {
  if (!isFavoriteStoreId(id)) return Promise.reject(favoriteInvalid());
  return execute(signal, actor, new URLSearchParams({ storeId: id }), "GET",
    (value, current) => parseFavoriteStoreState(value, current, id));
}
export function writeFavoriteStore(signal: AbortSignal, actor: string, id: string, favorite: boolean) {
  if (!isFavoriteStoreId(id) || typeof favorite !== "boolean" || typeof actor !== "string" || !actor) {
    return Promise.reject(favoriteInvalid());
  }
  return execute(signal, actor, new URLSearchParams({ storeId: id, favorite: String(favorite) }), "PUT",
    (value, current) => parseFavoriteStoreState(value, current, id, favorite));
}
