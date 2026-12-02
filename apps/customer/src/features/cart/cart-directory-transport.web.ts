import { type CustomerCartDirectory, customerCartDirectoryMaxBytes, DshPublicError, parseCustomerCartDirectory } from "@bthwani/dsh";
import { discardResponse, readBoundedJSON } from "@bthwani/http-json";
import { readCustomerAdmission } from "../access/customer-session-transport.web.ts";
import { createCartDirectoryTransport } from "./cart-directory-session.ts";

export const { verifyCartDirectorySession, readVerifiedCartDirectory } = createCartDirectoryTransport(
  readCustomerAdmission,
  async (before, after, signal, verify) => {
    signal.throwIfAborted();
    const path = "/api/customer-auth/carts" + (after === undefined ? "" : "?after=" + encodeURIComponent(after));
    let value: CustomerCartDirectory | undefined;
    try {
      const reply = await fetch(path, {
        method: "GET", credentials: "same-origin", redirect: "error", cache: "no-store", signal,
        headers: { "X-Customer-Context": encodeURIComponent(before.actorId) },
      });
      try {
        signal.throwIfAborted();
        if (reply.status === 200 && reply.headers.get("Cache-Control")?.toLowerCase() === "no-store") {
          const body = await readBoundedJSON(reply, { direction: "response", signal, maxBytes: customerCartDirectoryMaxBytes, timeoutMs: 2000 });
          signal.throwIfAborted();
          value = parseCustomerCartDirectory(body, before.actorId, after);
        }
      } finally {
        discardResponse(reply);
      }
    } catch {
      signal.throwIfAborted();
    }
    const current = await verify(signal, before.actorId);
    if (!value) throw new DshPublicError(503, "OWNER_UNAVAILABLE");
    return { value, expiresAt: current.expiresAt };
  },
);
