import { isPublicId } from "@bthwani/dsh";
import { captureJsonRecord } from "@bthwani/http-json";
import type { BrowserIdentitySession } from "@bthwani/identity";
import { createBrowserFinancialAccess } from "./browser-financial-access.ts";
import { WltReadError } from "./errors.ts";
import { fundingIdValid } from "./financial-domain.ts";
import { wltOperations } from "./generated/wlt-operations.ts";
import { commonOwnerRejectionCode, readBrowserOwner, readOwner, requestIsolatedAgreementCommand } from "./transport.ts";

const aggregateYerPattern = /^(?:0|[1-9][0-9]{0,37})$/;
const positiveInt64YerMax = 9223372036854775807n;
const positiveYerPattern = /^[1-9][0-9]{0,18}$/;
const clearanceKinds = ["VERIFIED_REMITTANCE", "LAWFUL_OFFSET", "REVERSAL"] as const;

export type CommissionRemittanceKind = (typeof clearanceKinds)[number];

export type StoreCommissionReceivablesSummary = Readonly<{
  storeId: string;
  currency: "YER";
  totalAccruedYer: string;
  totalClearedYer: string;
  outstandingYer: string;
  receivableCount: number;
  remittanceCount: number;
}>;

export type CommissionRemittanceInput = Readonly<{
  operationId: string;
  clearanceKind: CommissionRemittanceKind;
  amountYer: string;
  evidenceReference: string;
  reason: string;
}>;

export type CommissionRemittanceReceipt = Readonly<{
  storeId: string;
  operationId: string;
  clearanceKind: CommissionRemittanceKind;
  amountYer: string;
  currency: "YER";
  evidenceReference: string;
  state: "RECORDED" | "REPLAYED";
}>;

const summaryFields = [
  "storeId", "currency", "totalAccruedYer", "totalClearedYer",
  "outstandingYer", "receivableCount", "remittanceCount",
] as const;

const receiptFields = [
  "storeId", "operationId", "clearanceKind", "amountYer",
  "currency", "evidenceReference", "state",
] as const;

function validAggregateYer(value: unknown): value is string {
  return typeof value === "string" && aggregateYerPattern.test(value);
}

function validPositiveInt64Yer(value: unknown): value is string {
  return typeof value === "string" && positiveYerPattern.test(value) && BigInt(value) <= positiveInt64YerMax;
}

function validCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validBoundedText(value: unknown, min: number, max: number): value is string {
  if (typeof value !== "string" || value.trim() !== value) return false;
  let count = 0;
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return false;
    count++;
  }
  return count >= min && count <= max;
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

export function prepareCommissionRemittanceInput(input: CommissionRemittanceInput): CommissionRemittanceInput {
  const evidenceReference = input.evidenceReference.trim();
  const reason = input.reason.trim();
  if (
    !fundingIdValid(input.operationId) ||
    !clearanceKinds.includes(input.clearanceKind) ||
    !validPositiveInt64Yer(input.amountYer) ||
    !validBoundedText(evidenceReference, 4, 128) ||
    !validBoundedText(reason, 1, 300)
  ) {
    throw new WltReadError(400);
  }
  return Object.freeze({
    operationId: input.operationId,
    clearanceKind: input.clearanceKind,
    amountYer: input.amountYer,
    evidenceReference,
    reason,
  });
}

export function parseCommissionRemittanceReceipt(
  value: unknown,
  expected: Readonly<{ storeId: string; operationId: string; clearanceKind: CommissionRemittanceKind; amountYer: string; evidenceReference: string }>,
): CommissionRemittanceReceipt {
  const data = captureJsonRecord(value, receiptFields);
  if (
    !data ||
    data.storeId !== expected.storeId ||
    data.operationId !== expected.operationId ||
    data.clearanceKind !== expected.clearanceKind ||
    data.amountYer !== expected.amountYer ||
    data.currency !== "YER" ||
    data.evidenceReference !== expected.evidenceReference ||
    (data.state !== "RECORDED" && data.state !== "REPLAYED")
  ) {
    throw new WltReadError(502);
  }
  return Object.freeze({
    storeId: expected.storeId,
    operationId: expected.operationId,
    clearanceKind: expected.clearanceKind,
    amountYer: expected.amountYer,
    currency: "YER",
    evidenceReference: expected.evidenceReference,
    state: data.state,
  });
}

type ReceivablesOperation =
  | "getOperatorStoreCommissionReceivables"
  | "getOwnedMerchantStoreCommissionReceivables"
  | "recordOperatorStoreCommissionRemittance";

function receivablesPath(operation: ReceivablesOperation, storeId: string): string {
  if (!isPublicId(storeId)) throw new WltReadError(400);
  return wltOperations[operation].path.replace("{storeID}", storeId);
}

function settleRemittanceResponse(
  status: number,
  value: unknown,
  expected: Readonly<{ storeId: string; operationId: string; clearanceKind: CommissionRemittanceKind; amountYer: string; evidenceReference: string }>,
): CommissionRemittanceReceipt {
  if (status === 200) return parseCommissionRemittanceReceipt(value, expected);
  const error = captureJsonRecord(value, ["error"])?.error;
  if (status === 409 && error === "REMITTANCE_CONFLICT") throw new WltReadError(409, "REJECTED");
  if (status === 503 && error === "REMITTANCE_UNCONFIRMED") throw new WltReadError(503, "UNCONFIRMED");
  const common = commonOwnerRejectionCode(status);
  if (common && error === common) throw new WltReadError(status, "REJECTED");
  throw new WltReadError(502);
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

export function recordOperatorStoreCommissionRemittance(
  origin: string,
  bearer: string,
  storeId: string,
  input: CommissionRemittanceInput,
  signal: AbortSignal,
): Promise<CommissionRemittanceReceipt> {
  const operation = "recordOperatorStoreCommissionRemittance";
  const path = receivablesPath(operation, storeId);
  const prepared = prepareCommissionRemittanceInput(input);
  const expected = {
    storeId,
    operationId: prepared.operationId,
    clearanceKind: prepared.clearanceKind,
    amountYer: prepared.amountYer,
    evidenceReference: prepared.evidenceReference,
  };
  return requestIsolatedAgreementCommand(
    origin,
    bearer,
    path,
    JSON.stringify(prepared),
    signal,
    (status, value) => settleRemittanceResponse(status, value, expected),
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
    recordRemittance(storeId: string, input: CommissionRemittanceInput, signal: AbortSignal) {
      const operation = "recordOperatorStoreCommissionRemittance" as const;
      const path = receivablesPath(operation, storeId);
      const prepared = prepareCommissionRemittanceInput(input);
      const expected = {
        storeId,
        operationId: prepared.operationId,
        clearanceKind: prepared.clearanceKind,
        amountYer: prepared.amountYer,
        evidenceReference: prepared.evidenceReference,
      };
      return access.execute(operation, signal, (grant, lifetime, dispatch) =>
        requestIsolatedAgreementCommand(
          wltOrigin,
          grant,
          path,
          JSON.stringify(prepared),
          lifetime,
          (status, value) => settleRemittanceResponse(status, value, expected),
          "operator",
          dispatch,
        ),
      );
    },
  });
}
