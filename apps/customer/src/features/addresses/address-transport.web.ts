import {
  type CustomerAddressChange, DshPublicError, isCustomerAddressId, normalizeCustomerAddressChange,
  parseCustomerAddress, parseCustomerAddressPage, parseCustomerAddressResult, parseDeliveryServiceability,
} from "@bthwani/dsh";
import { discardCustomerResponse, readBoundedCustomerJSON } from "../access/bounded-customer-json.ts";
import { readCustomerAdmission } from "../access/customer-session-transport.web.ts";
import { addressDenied, addressInvalid, addressUnavailable, definitiveAddressRejection, runAddressOperation, verifyAddressActor } from "./address-session.ts";

const route = "/api/customer-auth/addresses";

export function verifyAddressSession(signal: AbortSignal, actor?: string) {
  return runAddressOperation(signal, false, lifetime => verifyAddressActor(readCustomerAdmission, lifetime, actor));
}

async function execute<T extends { actorId: string }>(
  signal: AbortSignal, expected: string | undefined, path: string, query: URLSearchParams,
  parse: (value: unknown, actor: string) => T, command?: CustomerAddressChange,
) {
  return runAddressOperation(signal, command !== undefined, async (lifetime, dispatch) => {
    const before = await verifyAddressActor(readCustomerAdmission, lifetime, expected);
    dispatch();
    const reply = await fetch(path + (query.size ? "?" + query.toString() : ""), {
      method: command ? "PUT" : "GET", credentials: "same-origin", redirect: "error", cache: "no-store", signal: lifetime,
      headers: { "X-Customer-Context": encodeURIComponent(before.actorId),
        ...(command ? { "Content-Type": "application/json" } : {}) },
      ...(command ? { body: JSON.stringify(command) } : {}),
    });
    try {
      lifetime.throwIfAborted();
      if (reply.headers.get("Cache-Control")?.toLowerCase() !== "no-store") throw addressUnavailable();
      const body = await readBoundedCustomerJSON({ headers: reply.headers, body: reply.body, signal: lifetime }, 32 * 1024);
      lifetime.throwIfAborted();
      let value: T | null = null;
      let rejection: DshPublicError | null = null;
      if (reply.status === 200) {
        value = parse(body, before.actorId);
      } else {
        if (!body || typeof body !== "object" || Array.isArray(body) ||
          Object.keys(body).length !== 1 || !("error" in body) || typeof body.error !== "string") throw addressUnavailable();
        const error = new DshPublicError(reply.status, body.error);
        if (command ? !definitiveAddressRejection(error) :
          !((error.status === 404 && error.code === "ADDRESS_NOT_FOUND") ||
            (error.status === 400 && error.code === "INVALID_REQUEST") ||
            (error.status === 401 && error.code === "UNAUTHORIZED") ||
            (error.status === 403 && error.code === "FORBIDDEN"))) throw addressUnavailable();
        rejection = error;
      }
      const after = await verifyAddressActor(readCustomerAdmission, lifetime, before.actorId);
      const expiresAt = Math.min(Date.parse(before.sessionExpiresAt), Date.parse(after.sessionExpiresAt));
      lifetime.throwIfAborted();
      if (!(expiresAt > Date.now())) throw addressDenied();
      if (rejection) throw rejection;
      if (!value || value.actorId !== after.actorId) throw addressDenied();
      return { value, expiresAt };
    } finally { discardCustomerResponse(reply); }
  });
}

export async function readVerifiedAddresses(signal: AbortSignal, actor?: string, after?: string) {
  if (after !== undefined && !isCustomerAddressId(after)) throw addressInvalid();
  const result = await execute(signal, actor, route, new URLSearchParams(after ? { after } : {}),
    (value, current) => parseCustomerAddressPage(value, current, after));
  return { page: result.value, expiresAt: result.expiresAt };
}
export async function readVerifiedAddress(signal: AbortSignal, actor: string, id: string) {
  if (!isCustomerAddressId(id)) throw addressInvalid();
  const result = await execute(signal, actor, route, new URLSearchParams({ addressId: id }),
    (value, current) => parseCustomerAddress(value, current, id));
  return { address: result.value.address, expiresAt: result.expiresAt };
}
export async function writeVerifiedAddress(actor: string, id: string, change: CustomerAddressChange, signal: AbortSignal) {
  const command = normalizeCustomerAddressChange(change);
  if (!isCustomerAddressId(id) || !command) throw addressInvalid();
  const result = await execute(signal, actor, route, new URLSearchParams({ addressId: id }),
    (value, current) => parseCustomerAddressResult(value, current, id, command), command);
  return result.value;
}
export async function readVerifiedDeliveryServiceability(actor: string, store: string, address: string, signal: AbortSignal) {
  if (!isCustomerAddressId(address) || typeof store !== "string" || !/^[a-z0-9-]{1,64}$/.test(store)) throw addressInvalid();
  const result = await execute(signal, actor, "/api/customer-auth/serviceability", new URLSearchParams({ storeId: store, addressId: address }),
    (value, current) => parseDeliveryServiceability(value, current, store, address));
  return result.value;
}
