import { isIdentityCredential } from "@bthwani/identity";
import { DshPublicError, isPublicId } from "./client-core.ts";
import type { CheckoutFulfillmentMode } from "./customer-checkout-review.ts";
import { dshOperations } from "./generated/dsh-operations.ts";
import { exactOwnerKeys, ownerRecord } from "./owner-data.ts";
import { privateOwnerRequest } from "./private-owner-request.ts";

const stages = ["CREATED", "MERCHANT_ACCEPTED", "PREPARING"] as const;
const readyStages = {
  BTHWANI_CAPTAIN: "READY_FOR_DISPATCH",
  PARTNER_CAPTAIN: "READY_FOR_STORE_CAPTAIN",
  CUSTOMER_PICKUP: "READY_FOR_PICKUP",
} as const satisfies Record<CheckoutFulfillmentMode, string>;

export type OrderPreparation = Readonly<{
  storeId: string;
  orderId: string;
  fulfillmentMode: CheckoutFulfillmentMode;
  stage: (typeof stages)[number] | (typeof readyStages)[CheckoutFulfillmentMode];
  version: number;
}>;

export async function readOrderPreparation(origin: string, bearer: string, storeId: string, orderId: string,
  signal?: AbortSignal): Promise<OrderPreparation> {
  if (!isIdentityCredential(bearer)) throw new DshPublicError(401, "UNAUTHENTICATED");
  if (!isPublicId(storeId) || typeof orderId !== "string" || orderId.length !== 38 || !/^order-[a-f0-9]{32}$/.test(orderId)) {
    throw new DshPublicError(400, "INVALID_REQUEST");
  }
  const loopback = /^http:\/\/(?:127\.0\.0\.1|10\.0\.2\.2):([1-9][0-9]{0,4})$/.exec(origin);
  if (!loopback || Number(loopback[1]) > 65535) throw new DshPublicError(503, "OWNER_UNAVAILABLE");
  const operation = dshOperations.readOrderPreparation;
  const path = operation.path.replace("{storeID}", storeId).replace("{orderID}", orderId);
  const record = ownerRecord(await privateOwnerRequest(origin, path, bearer, operation.method, undefined, signal, [200], 4096));
  if (signal?.aborted) throw new DshPublicError(0, "OWNER_RESPONSE_STALE");
  if (!record || !exactOwnerKeys(record, ["storeId", "orderId", "fulfillmentMode", "stage", "version"]) ||
      record.storeId !== storeId || record.orderId !== orderId) throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  const { fulfillmentMode, stage, version } = record;
  if (typeof fulfillmentMode !== "string" || !Object.hasOwn(readyStages, fulfillmentMode) ||
      typeof version !== "number" || !Number.isInteger(version) || version < 1 || version > 4) {
    throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  }
  const mode = fulfillmentMode as CheckoutFulfillmentMode;
  const expectedStage = version === 4 ? readyStages[mode] : stages[version - 1];
  if (!expectedStage || stage !== expectedStage) throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  return { storeId, orderId, fulfillmentMode: mode, stage: expectedStage, version };
}
