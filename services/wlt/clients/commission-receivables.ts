import { isPublicId } from "@bthwani/dsh";
import { captureJsonRecord } from "@bthwani/http-json";
import type { BrowserIdentitySession } from "@bthwani/identity";
import { createBrowserFinancialAccess } from "./browser-financial-access.ts";
import { WltReadError } from "./errors.ts";
import { wltOperations } from "./generated/wlt-operations.ts";
import { readBrowserOwner, readOwner } from "./transport.ts";

const aggregateYerPattern = /^(?:0|[1-9][0-9]{0,37})$/;

export type StoreCommissionReceivablesSummary = Readonly<{
  storeId: string;
  currency: "YER";
  totalAccruedYer: string;
  totalClearedYer: string;
  outstandingYer: string;
  receivableCount: number;
  remittanceCount: number;
}>;

const summaryFields = [
  "storeId", "currency", "totalAccruedYer", "totalClearedYer",
  "outstandingYer", "receivableCount", "remittanceCount",
] as const;

function validAggregateYer(value: unknown): value is string {
  return typeof value === "string" && aggregateYerPattern.test(value);
}

function validCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function parseStoreCommissionReceivablesSummary(
  value: unknown,
  storeId: string,
): StoreCommissionReceivablesSummary {
  const data = captureJsonRecord(value, summaryFields);
  if (!data || !isPublicId(storeId) || data.storeId !== storeId || data.currency !== "YER") {
    throw new WltReadError(502);
  }
  const { totalAccruedYer, totalClearedYer, outstandingYer, receivableCount, remittanceCount } = data;
  if (
    !validAggregateYer(totalAccruedYer) ||
    !validAggregateYer(totalClearedYer) ||
    !validAggregateYer(outstandingYer) ||
    !validCount(receivableCount) ||
    !validCount(remittanceCount)
  ) {
    throw new WltReadError(502);
  }
  if (BigInt(totalAccruedYer) !== BigInt(totalClearedYer) + BigInt(outstandingYer)) {
    throw new WltReadError(502);
  }
  return Object.freeze({
    storeId,
    currency: "YER",
    totalAccruedYer,
    totalClearedYer,
    outstandingYer,
    receivableCount,
    remittanceCount,
  });
}

type ReceivablesOperation =
  | "getOperatorStoreCommissionReceivables"
  | "getOwnedMerchantStoreCommissionReceivables";

function receivablesPath(operation: ReceivablesOperation, storeId: string): string {
  if (!isPublicId(storeId)) throw new WltReadError(400);
  return wltOperations[operation].path.replace("{storeID}", storeId);
}

export function readOperatorStoreCommissionReceivables(
  origin: string,
  bearer: string,
  storeId: string,
  signal: AbortSignal,
): Promise<StoreCommissionReceivablesSummary> {
  const operation = "getOperatorStoreCommissionReceivables";
  return readOwner(
    origin,
    bearer,
    wltOperations[operation].method,
    receivablesPath(operation, storeId),
    signal,
    (value) => parseStoreCommissionReceivablesSummary(value, storeId),
  );
}

export function readOwnedMerchantStoreCommissionReceivables(
  origin: string,
  bearer: string,
  storeId: string,
  signal: AbortSignal,
): Promise<StoreCommissionReceivablesSummary> {
  const operation = "getOwnedMerchantStoreCommissionReceivables";
  return readOwner(
    origin,
    bearer,
    wltOperations[operation].method,
    receivablesPath(operation, storeId),
    signal,
    (value) => parseStoreCommissionReceivablesSummary(value, storeId),
  );
}

export function createBrowserFinanceCommissionReceivables(
  identityOrigin: string,
  wltOrigin: string,
  session: BrowserIdentitySession,
) {
  const access = createBrowserFinancialAccess(identityOrigin, wltOrigin, session, ["operator"]);
  return Object.freeze({
    read(storeId: string, signal: AbortSignal) {
      const operation = "getOperatorStoreCommissionReceivables" as const;
      const path = receivablesPath(operation, storeId);
      return access.execute(operation, signal, (grant, lifetime, dispatch) =>
        readBrowserOwner(
          wltOrigin,
          grant,
          "operator",
          path,
          lifetime,
          (value) => parseStoreCommissionReceivablesSummary(value, storeId),
          undefined,
          dispatch,
        ),
      );
    },
  });
}
