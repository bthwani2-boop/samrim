import { DshPublicError, parseCustomerCartDirectory } from "@bthwani/dsh";
import { discardResponse, readBoundedJSON } from "@bthwani/http-json";
import { identitySessionExpiryMilliseconds } from "@bthwani/identity";
import { readCustomerAdmission } from "../access/customer-session-transport.web.ts";
import { createCartDirectoryTransport } from "./cart-directory-session.ts";

function confirmedDenial(status: number, body: unknown): boolean {
  return body !== null && typeof body === "object" && !Array.isArray(body) &&
    Object.keys(body).length === 1 && Object.hasOwn(body, "error") && "error" in body &&
    ((status === 401 && body.error === "UNAUTHORIZED") || (status === 403 && body.error === "FORBIDDEN"));
}

export const { verifyCartDirectorySession, readVerifiedCartDirectory } = createCartDirectoryTransport(
  readCustomerAdmission,
  async (before, after, signal, verify) => {
    signal.throwIfAborted();
    const path = "/api/customer-auth/carts" + (after === undefined ? "" : "?after=" + encodeURIComponent(after));
    const reply = await fetch(path, {
      method: "GET", credentials: "same-origin", redirect: "error", cache: "no-store", signal,
      headers: { "X-Customer-Context": encodeURIComponent(before.actorId) },
    });
    try {
      signal.throwIfAborted();
      if (reply.headers.get("Cache-Control")?.toLowerCase() !== "no-store") throw new DshPublicError(503, "OWNER_UNAVAILABLE");
      const body = await readBoundedJSON(reply, { direction: "response", signal, maxBytes: 32768, timeoutMs: 2000 });
      signal.throwIfAborted();
      if (reply.status !== 200) {
        // A valid route refusal warrants rechecking Identity; it does not
        // itself establish the current browser session's disappearance.
        if (confirmedDenial(reply.status, body)) await verify(signal, before.actorId);
        throw new DshPublicError(503, "OWNER_UNAVAILABLE");
      }
      const value = parseCustomerCartDirectory(body, before.actorId, after);
      const current = await verify(signal, before.actorId);
      return { value, expiresAt: identitySessionExpiryMilliseconds(current.sessionExpiresAt) ?? 0 };
    } finally {
      discardResponse(reply);
    }
  },
);
