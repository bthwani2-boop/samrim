import { type CustomerAddressChange, customerAddressPageMaxBytes, DshPublicError, isCustomerAddressId, isPublicId, normalizeCustomerAddressChange, parseCustomerAddress, parseCustomerAddressPage, parseCustomerAddressResult, parseDeliveryServiceability } from "@bthwani/dsh";
import { discardResponse, readBoundedJSON } from "@bthwani/http-json";
import { readCustomerAdmission } from "../access/customer-session-transport.web.ts";
import { type AddressOperation, addressDenied, addressInvalid, addressUnavailable, definitiveAddressRejection, runAddressOperation, verifyAddressActor } from "./address-session.ts";

const route = "/api/customer-auth/addresses";

export function verifyAddressSession(signal: AbortSignal, actor?: string) {
  return runAddressOperation(signal, "session", lifetime => verifyAddressActor(readCustomerAdmission, lifetime, actor));
}

async function execute<T extends { actorId: string }>(
  signal: AbortSignal, expected: string | undefined, kind: AddressOperation, path: string, query: URLSearchParams,
  parse: (value: unknown, actor: string) => T, command?: CustomerAddressChange,
) {
  return runAddressOperation(signal, kind, async (lifetime, dispatch) => {
    const before = await verifyAddressActor(readCustomerAdmission, lifetime, expected);
    dispatch();
    let value: T | undefined;
    let rejection: DshPublicError | undefined;
    try {
      const reply = await fetch(path + (query.size ? "?" + query.toString() : ""), {
        method: command ? "PUT" : "GET", credentials: "same-origin", redirect: "error", cache: "no-store", signal: lifetime,
        headers: { "X-Customer-Context": encodeURIComponent(before.actorId),
          ...(command ? { "Content-Type": "application/json" } : {}) },
        ...(command ? { body: JSON.stringify(command) } : {}),
      });
      try {
        lifetime.throwIfAborted();
        if (reply.headers.get("Cache-Control")?.toLowerCase() === "no-store") {
          const maxBytes = kind === "list" && reply.status === 200 ? customerAddressPageMaxBytes : 32 * 1024;
          const body = await readBoundedJSON(reply, { direction: "response", signal: lifetime, maxBytes, timeoutMs: 2000 });
          lifetime.throwIfAborted();
          if (reply.status === 200) {
            value = parse(body, before.actorId);
          } else if (body && typeof body === "object" && !Array.isArray(body) &&
            Object.keys(body).length === 1 && "error" in body && typeof body.error === "string") {
            const error = new DshPublicError(reply.status, body.error);
            if (definitiveAddressRejection(error, kind)) rejection = error;
          }
        }
      } finally { discardResponse(reply); }
    } catch { lifetime.throwIfAborted(); }
    // Neither owner rejection nor malformed/absent data proves a revoked
    // Identity session. Recheck independently before interpreting either.
    const after = await verifyAddressActor(readCustomerAdmission, lifetime, before.actorId);
    const expiresAt = Math.min(Date.parse(before.sessionExpiresAt), Date.parse(after.sessionExpiresAt));
    lifetime.throwIfAborted();
    if (!(expiresAt > Date.now())) throw addressDenied();
    if (rejection) throw rejection;
    if (!value || value.actorId !== after.actorId) throw addressUnavailable();
    return { value, expiresAt };
  });
}

export async function readVerifiedAddresses(signal: AbortSignal, actor?: string, after?: string) {
  if (after !== undefined && !isCustomerAddressId(after)) throw addressInvalid();
  const result = await execute(signal, actor, "list", route, new URLSearchParams(after ? { after } : {}),
    (value, current) => parseCustomerAddressPage(value, current, after));
  return { page: result.value, expiresAt: result.expiresAt };
}
export async function readVerifiedAddress(signal: AbortSignal, actor: string, id: string) {
  if (!isCustomerAddressId(id)) throw addressInvalid();
  const result = await execute(signal, actor, "read", route, new URLSearchParams({ addressId: id }),
    (value, current) => parseCustomerAddress(value, current, id));
  return { address: result.value.address, expiresAt: result.expiresAt };
}
export async function writeVerifiedAddress(actor: string, id: string, change: CustomerAddressChange, signal: AbortSignal) {
  const command = normalizeCustomerAddressChange(change);
  if (!isCustomerAddressId(id) || !command) throw addressInvalid();
  const result = await execute(signal, actor, "save", route, new URLSearchParams({ addressId: id }),
    (value, current) => parseCustomerAddressResult(value, current, id, command), command);
  return result.value;
}
export async function readVerifiedDeliveryServiceability(actor: string, store: string, address: string, signal: AbortSignal) {
  if (!isCustomerAddressId(address) || !isPublicId(store)) throw addressInvalid();
  const result = await execute(signal, actor, "serviceability", "/api/customer-auth/serviceability", new URLSearchParams({ storeId: store, addressId: address }),
    (value, current) => parseDeliveryServiceability(value, current, store, address));
  return result;
}
