import { type CustomerCartDirectory, customerCartDirectoryMaxBytes, DshPublicError, listBrowserCustomerCarts, parseCustomerCartDirectory } from "@bthwani/dsh";
import { discardResponse, readBoundedJSON } from "@bthwani/http-json";
import { IdentityClientError } from "@bthwani/identity";
import { directCustomerOwnerOrigins, directCustomerSession, readCustomerAdmission, usesDirectCustomerSession } from "../access/customer-session-transport.web.ts";
import { createCartDirectoryTransport } from "./cart-directory-session.ts";

export const cartDirectoryConfigured = true;
export const cartDirectoryReadOnly = usesDirectCustomerSession;

export const { verifyCartDirectorySession, readVerifiedCartDirectory } = createCartDirectoryTransport(
  async (signal, actor, familyId, renew) => {
    if (!usesDirectCustomerSession()) {
      if (familyId !== undefined) throw new DshPublicError(401, "UNAUTHORIZED");
      return readCustomerAdmission(signal);
    }
    if ((actor === undefined) !== (familyId === undefined)) throw new DshPublicError(401, "UNAUTHORIZED");
    const expected = actor !== undefined && familyId !== undefined ? { actorId: actor, familyId } : undefined;
    const identity = directCustomerSession();
    const state = renew ? await identity.renew(signal, expected) : await identity.observe(signal, expected);
    return { enabled: state.enabled, session: state.renewalRequired ? null : state.session };
  },
  async (before, after, signal, verify, ensureCurrent) => {
    ensureCurrent();
    if (usesDirectCustomerSession()) {
      if (!before.familyId) throw new DshPublicError(401, "UNAUTHORIZED");
      const owners = directCustomerOwnerOrigins();
      try {
        const result = await listBrowserCustomerCarts(
          owners.identity, owners.dsh, { ...before, familyId: before.familyId }, signal, after,
        );
        ensureCurrent();
        return result;
      } catch (cause) {
        ensureCurrent();
        if (cause instanceof IdentityClientError &&
            ((cause.status === 409 && cause.code === "SESSION_CONTEXT_CHANGED") ||
             (cause.status === 401 && cause.code === "UNAUTHORIZED"))) {
          throw new DshPublicError(401, "UNAUTHORIZED");
        }
        throw cause;
      }
    }
    const path = "/api/customer-auth/carts" + (after === undefined ? "" : "?after=" + encodeURIComponent(after));
    let value: CustomerCartDirectory | undefined;
    try {
      const reply = await fetch(path, {
        method: "GET", credentials: "same-origin", redirect: "error", cache: "no-store", signal,
        headers: { "X-Customer-Context": encodeURIComponent(before.actorId) },
      });
      try {
        ensureCurrent();
        if (reply.status === 200 && reply.headers.get("Cache-Control")?.toLowerCase() === "no-store") {
          const body = await readBoundedJSON(reply, { direction: "response", signal, maxBytes: customerCartDirectoryMaxBytes, timeoutMs: 2000 });
          ensureCurrent();
          value = parseCustomerCartDirectory(body, before.actorId, after);
        }
      } finally {
        discardResponse(reply);
      }
    } catch {
      ensureCurrent();
    }
    const current = await verify(before.actorId);
    if (!value) throw new DshPublicError(503, "OWNER_UNAVAILABLE");
    return { value, expiresAt: current.expiresAt };
  },
);
