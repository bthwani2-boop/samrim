import { createBrowserCustomerCheckoutIntents, customerCheckoutIntentPageMaxBytes, DshPublicError, parseCustomerCheckoutIntentPage, parseCustomerCheckoutIntentReceipt } from "@bthwani/dsh";
import { discardResponse, readBoundedJSON } from "@bthwani/http-json";
import { directCustomerOwnerOrigins, readCustomerAdmission, usesDirectCustomerSession } from "../access/customer-session-transport.web.ts";
import { createCheckoutIntentTransport, intentFailure } from "./checkout-intent-transport-core.ts";

export const { recordCheckoutIntent, readCheckoutIntent, listCheckoutIntents } = createCheckoutIntentTransport(async (actor, store, operation, input, signal, dispatch, directory, familyId) => {
  const before = await readCustomerAdmission(signal);
  if (!before.enabled) return { kind: "unavailable" };
  if (before.session?.actorId !== actor || Date.parse(before.session.sessionExpiresAt) <= Date.now()) return { kind: "signed-out" };
  const initial = before.session;
  const direct = usesDirectCustomerSession();
  const expectedFamily = directory ? directory.familyId : familyId;
  if (direct ? !expectedFamily || initial.familyId !== expectedFamily : expectedFamily !== undefined) return { kind: "signed-out" };
  const exchange = async () => {
    try {
      if (direct && initial.familyId) {
        const owners = directCustomerOwnerOrigins();
        const intents = createBrowserCustomerCheckoutIntents(owners.identity, owners.dsh, { ...initial, familyId: initial.familyId });
        if (directory) return { kind: "directory", page: await intents.list(store, directory.after, signal) } as const;
        const receipt = input === undefined ? await intents.read(store, operation, signal)
          : await intents.record(store, operation, input, signal, dispatch);
        return { kind: "recorded", receipt } as const;
      }
      signal.throwIfAborted();
      if (input !== undefined) dispatch();
      const response = await fetch("/api/customer-auth/checkout-intent?" + new URLSearchParams(directory ? { storeId: store, ...(directory.after === undefined ? {} : { after: directory.after }) } : { storeId: store, operationId: operation }), {
        method: input === undefined ? "GET" : "POST", credentials: "same-origin", redirect: "error", cache: "no-store", signal,
        headers: { "X-Customer-Context": encodeURIComponent(actor), ...(input === undefined ? {} : { "Content-Type": "application/json" }) },
        ...(input === undefined ? {} : { body: JSON.stringify(input) }),
      });
      try {
        if (response.headers.get("Cache-Control")?.toLowerCase() !== "no-store") return { kind: "unavailable" } as const;
        const body = await readBoundedJSON(response, { direction: "response", signal, maxBytes: directory ? customerCheckoutIntentPageMaxBytes : 4096, timeoutMs: 2000 });
        if (response.status === 200) return directory
          ? { kind: "directory", page: parseCustomerCheckoutIntentPage(body, actor, store, directory.after) } as const
          : { kind: "recorded", receipt: parseCustomerCheckoutIntentReceipt(body, actor, store, operation, input) } as const;
        if (body && typeof body === "object" && Object.keys(body).length === 1 && "error" in body && typeof body.error === "string") {
          return intentFailure(new DshPublicError(response.status, body.error));
        }
        return { kind: "unavailable" } as const;
      } finally { discardResponse(response); }
    } catch (error) { return intentFailure(error); }
  };
  const outcome = await exchange();
  const after = await readCustomerAdmission(signal);
  if (!after.enabled) return { kind: "unavailable" };
  if (after.session?.actorId !== actor || (direct && after.session.familyId !== initial.familyId)) return { kind: "signed-out" };
  return { outcome, expiresAt: Math.min(Date.parse(before.session.sessionExpiresAt), Date.parse(after.session.sessionExpiresAt)) };
});
