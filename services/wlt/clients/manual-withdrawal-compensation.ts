import { captureJsonRecord } from "@bthwani/http-json";
import { type BrowserIdentitySession, isIdentityActorId } from "@bthwani/identity";
import { createBrowserFinancialAccess } from "./browser-financial-access.ts";
import { WltReadError } from "./errors.ts";
import { fundingIdValid } from "./financial-domain.ts";
import { wltOperations } from "./generated/wlt-operations.ts";
import { commonOwnerRejectionCode, readBrowserOwner, readOwner, requestIsolatedAgreementCommand } from "./transport.ts";

const positiveInt64YerMax = 9223372036854775807n;
const positiveYerPattern = /^[1-9][0-9]{0,18}$/;
const stages = ["REQUESTED", "APPROVED_HELD", "RECONCILED_COMPLETED", "REJECTED"] as const;

export type ManualWithdrawalStage = (typeof stages)[number];

export type CustomerManualWithdrawalStatus = Readonly<{
  withdrawalId: string;
  customerActorId: string;
  amountYer: string;
  currency: "YER";
  currentStage: ManualWithdrawalStage;
  statementReference: string | null;
}>;

export type CustomerManualWithdrawalReadback = Readonly<{
  withdrawalId: string;
  withdrawal: CustomerManualWithdrawalStatus | null;
}>;

export type CustomerManualWithdrawalEventInput = Readonly<{
  operationId: string;
  stage: ManualWithdrawalStage;
  customerActorId: string;
  amountYer: string;
  statementReference: string | null;
  reason: string;
}>;

export type CustomerManualWithdrawalEventReceipt = Readonly<{
  withdrawalId: string;
  stage: ManualWithdrawalStage;
  operationId: string;
  customerActorId: string;
  amountYer: string;
  currency: "YER";
  state: "RECORDED" | "REPLAYED";
}>;

export type OrderRefundCompensationItem = Readonly<{
  adjustmentId: string;
  orderId: string;
  orderLineId: string;
  customerActorId: string;
  originalLineAmountYer: string;
  compensatedAmountYer: string;
  currency: "YER";
}>;

export type OrderRefundCompensationsReadback = Readonly<{
  orderId: string;
  items: readonly OrderRefundCompensationItem[];
}>;

export type OrderRefundCompensationInput = Readonly<{
  adjustmentId: string;
  orderLineId: string;
  customerActorId: string;
  originalLineAmountYer: string;
  compensatedAmountYer: string;
  reason: string;
}>;

export type OrderRefundCompensationReceipt = Readonly<{
  adjustmentId: string;
  orderId: string;
  orderLineId: string;
  customerActorId: string;
  compensatedAmountYer: string;
  currency: "YER";
  state: "RECORDED" | "REPLAYED";
}>;

function validPositiveYer(value: unknown): value is string {
  return typeof value === "string" && positiveYerPattern.test(value) && BigInt(value) <= positiveInt64YerMax;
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

export function parseCustomerManualWithdrawalReadback(
  value: unknown,
  withdrawalId: string,
): CustomerManualWithdrawalReadback {
  const data = captureJsonRecord(value, ["withdrawalId", "withdrawal"]);
  if (!data || !fundingIdValid(withdrawalId) || data.withdrawalId !== withdrawalId) throw new WltReadError(502);
  if (data.withdrawal === null) return Object.freeze({ withdrawalId, withdrawal: null });
  const item = captureJsonRecord(data.withdrawal, [
    "withdrawalId", "customerActorId", "amountYer", "currency", "currentStage", "statementReference",
  ]);
  if (
    !item ||
    item.withdrawalId !== withdrawalId ||
    !isIdentityActorId(item.customerActorId) ||
    !validPositiveYer(item.amountYer) ||
    item.currency !== "YER" ||
    !stages.includes(item.currentStage as ManualWithdrawalStage)
  ) {
    throw new WltReadError(502);
  }
  const ref = item.statementReference;
  if (item.currentStage === "RECONCILED_COMPLETED") {
    if (!validBoundedText(ref, 4, 128)) throw new WltReadError(502);
  } else if (ref !== null) {
    throw new WltReadError(502);
  }
  return Object.freeze({
    withdrawalId,
    withdrawal: Object.freeze({
      withdrawalId,
      customerActorId: item.customerActorId,
      amountYer: item.amountYer,
      currency: "YER",
      currentStage: item.currentStage as ManualWithdrawalStage,
      statementReference: ref,
    }),
  });
}

export function prepareCustomerManualWithdrawalEventInput(
  input: CustomerManualWithdrawalEventInput,
): CustomerManualWithdrawalEventInput {
  const reason = input.reason.trim();
  const ref = input.statementReference === null ? null : input.statementReference.trim();
  if (
    !fundingIdValid(input.operationId) ||
    !stages.includes(input.stage) ||
    !isIdentityActorId(input.customerActorId) ||
    !validPositiveYer(input.amountYer) ||
    !validBoundedText(reason, 1, 300) ||
    (input.stage === "RECONCILED_COMPLETED" ? !validBoundedText(ref, 4, 128) : ref !== null)
  ) {
    throw new WltReadError(400);
  }
  return Object.freeze({
    operationId: input.operationId,
    stage: input.stage,
    customerActorId: input.customerActorId,
    amountYer: input.amountYer,
    statementReference: ref,
    reason,
  });
}

export function parseCustomerManualWithdrawalEventReceipt(
  value: unknown,
  expected: Readonly<{ withdrawalId: string; stage: ManualWithdrawalStage; operationId: string; customerActorId: string; amountYer: string }>,
): CustomerManualWithdrawalEventReceipt {
  const data = captureJsonRecord(value, [
    "withdrawalId", "stage", "operationId", "customerActorId", "amountYer", "currency", "state",
  ]);
  if (
    !data ||
    data.withdrawalId !== expected.withdrawalId ||
    data.stage !== expected.stage ||
    data.operationId !== expected.operationId ||
    data.customerActorId !== expected.customerActorId ||
    data.amountYer !== expected.amountYer ||
    data.currency !== "YER" ||
    (data.state !== "RECORDED" && data.state !== "REPLAYED")
  ) {
    throw new WltReadError(502);
  }
  return Object.freeze({ ...expected, currency: "YER", state: data.state });
}

export function parseOrderRefundCompensationsReadback(
  value: unknown,
  orderId: string,
): OrderRefundCompensationsReadback {
  const data = captureJsonRecord(value, ["orderId", "items"]);
  if (!data || !fundingIdValid(orderId) || data.orderId !== orderId || !Array.isArray(data.items)) {
    throw new WltReadError(502);
  }
  const items: OrderRefundCompensationItem[] = [];
  for (const raw of data.items) {
    const item = captureJsonRecord(raw, [
      "adjustmentId", "orderId", "orderLineId", "customerActorId",
      "originalLineAmountYer", "compensatedAmountYer", "currency",
    ]);
    if (
      !item ||
      !fundingIdValid(item.adjustmentId) ||
      item.orderId !== orderId ||
      !fundingIdValid(item.orderLineId) ||
      !isIdentityActorId(item.customerActorId) ||
      !validPositiveYer(item.originalLineAmountYer) ||
      !validPositiveYer(item.compensatedAmountYer) ||
      BigInt(item.compensatedAmountYer) > BigInt(item.originalLineAmountYer) ||
      item.currency !== "YER"
    ) {
      throw new WltReadError(502);
    }
    items.push(Object.freeze({
      adjustmentId: item.adjustmentId,
      orderId,
      orderLineId: item.orderLineId,
      customerActorId: item.customerActorId,
      originalLineAmountYer: item.originalLineAmountYer,
      compensatedAmountYer: item.compensatedAmountYer,
      currency: "YER",
    }));
  }
  return Object.freeze({ orderId, items: Object.freeze(items) });
}

export function prepareOrderRefundCompensationInput(
  input: OrderRefundCompensationInput,
): OrderRefundCompensationInput {
  const reason = input.reason.trim();
  if (
    !fundingIdValid(input.adjustmentId) ||
    !fundingIdValid(input.orderLineId) ||
    !isIdentityActorId(input.customerActorId) ||
    !validPositiveYer(input.originalLineAmountYer) ||
    !validPositiveYer(input.compensatedAmountYer) ||
    BigInt(input.compensatedAmountYer) > BigInt(input.originalLineAmountYer) ||
    !validBoundedText(reason, 1, 300)
  ) {
    throw new WltReadError(400);
  }
  return Object.freeze({
    adjustmentId: input.adjustmentId,
    orderLineId: input.orderLineId,
    customerActorId: input.customerActorId,
    originalLineAmountYer: input.originalLineAmountYer,
    compensatedAmountYer: input.compensatedAmountYer,
    reason,
  });
}

export function parseOrderRefundCompensationReceipt(
  value: unknown,
  expected: Readonly<{ adjustmentId: string; orderId: string; orderLineId: string; customerActorId: string; compensatedAmountYer: string }>,
): OrderRefundCompensationReceipt {
  const data = captureJsonRecord(value, [
    "adjustmentId", "orderId", "orderLineId", "customerActorId", "compensatedAmountYer", "currency", "state",
  ]);
  if (
    !data ||
    data.adjustmentId !== expected.adjustmentId ||
    data.orderId !== expected.orderId ||
    data.orderLineId !== expected.orderLineId ||
    data.customerActorId !== expected.customerActorId ||
    data.compensatedAmountYer !== expected.compensatedAmountYer ||
    data.currency !== "YER" ||
    (data.state !== "RECORDED" && data.state !== "REPLAYED")
  ) {
    throw new WltReadError(502);
  }
  return Object.freeze({ ...expected, currency: "YER", state: data.state });
}

function settleWithdrawalResponse(
  status: number,
  value: unknown,
  expected: Readonly<{ withdrawalId: string; stage: ManualWithdrawalStage; operationId: string; customerActorId: string; amountYer: string }>,
): CustomerManualWithdrawalEventReceipt {
  if (status === 200) return parseCustomerManualWithdrawalEventReceipt(value, expected);
  const error = captureJsonRecord(value, ["error"])?.error;
  if (status === 409 && error === "WITHDRAWAL_CONFLICT") throw new WltReadError(409, "REJECTED");
  if (status === 503 && error === "WITHDRAWAL_UNCONFIRMED") throw new WltReadError(503, "UNCONFIRMED");
  const common = commonOwnerRejectionCode(status);
  if (common && error === common) throw new WltReadError(status, "REJECTED");
  throw new WltReadError(502);
}

function settleCompensationResponse(
  status: number,
  value: unknown,
  expected: Readonly<{ adjustmentId: string; orderId: string; orderLineId: string; customerActorId: string; compensatedAmountYer: string }>,
): OrderRefundCompensationReceipt {
  if (status === 200) return parseOrderRefundCompensationReceipt(value, expected);
  const error = captureJsonRecord(value, ["error"])?.error;
  if (status === 409 && error === "COMPENSATION_CONFLICT") throw new WltReadError(409, "REJECTED");
  if (status === 503 && error === "COMPENSATION_UNCONFIRMED") throw new WltReadError(503, "UNCONFIRMED");
  const common = commonOwnerRejectionCode(status);
  if (common && error === common) throw new WltReadError(status, "REJECTED");
  throw new WltReadError(502);
}

export function readOperatorCustomerManualWithdrawal(
  origin: string,
  bearer: string,
  withdrawalId: string,
  signal: AbortSignal,
): Promise<CustomerManualWithdrawalReadback> {
  if (!fundingIdValid(withdrawalId)) throw new WltReadError(400);
  const path = wltOperations.getOperatorCustomerManualWithdrawal.path.replace("{withdrawalId}", withdrawalId);
  return readOwner(origin, bearer, "GET", path, signal, (v) => parseCustomerManualWithdrawalReadback(v, withdrawalId));
}

export function recordOperatorCustomerManualWithdrawalEvent(
  origin: string,
  bearer: string,
  withdrawalId: string,
  input: CustomerManualWithdrawalEventInput,
  signal: AbortSignal,
): Promise<CustomerManualWithdrawalEventReceipt> {
  if (!fundingIdValid(withdrawalId)) throw new WltReadError(400);
  const prepared = prepareCustomerManualWithdrawalEventInput(input);
  const expected = {
    withdrawalId,
    stage: prepared.stage,
    operationId: prepared.operationId,
    customerActorId: prepared.customerActorId,
    amountYer: prepared.amountYer,
  };
  const path = wltOperations.recordOperatorCustomerManualWithdrawalEvent.path.replace("{withdrawalId}", withdrawalId);
  return requestIsolatedAgreementCommand(
    origin,
    bearer,
    path,
    JSON.stringify(prepared),
    signal,
    (status, value) => settleWithdrawalResponse(status, value, expected),
  );
}

export function listOperatorOrderRefundCompensations(
  origin: string,
  bearer: string,
  orderId: string,
  signal: AbortSignal,
): Promise<OrderRefundCompensationsReadback> {
  if (!fundingIdValid(orderId)) throw new WltReadError(400);
  const path = wltOperations.listOperatorOrderRefundCompensations.path.replace("{orderId}", orderId);
  return readOwner(origin, bearer, "GET", path, signal, (v) => parseOrderRefundCompensationsReadback(v, orderId));
}

export function recordOperatorOrderRefundCompensation(
  origin: string,
  bearer: string,
  orderId: string,
  input: OrderRefundCompensationInput,
  signal: AbortSignal,
): Promise<OrderRefundCompensationReceipt> {
  if (!fundingIdValid(orderId)) throw new WltReadError(400);
  const prepared = prepareOrderRefundCompensationInput(input);
  const expected = {
    adjustmentId: prepared.adjustmentId,
    orderId,
    orderLineId: prepared.orderLineId,
    customerActorId: prepared.customerActorId,
    compensatedAmountYer: prepared.compensatedAmountYer,
  };
  const path = wltOperations.recordOperatorOrderRefundCompensation.path.replace("{orderId}", orderId);
  return requestIsolatedAgreementCommand(
    origin,
    bearer,
    path,
    JSON.stringify(prepared),
    signal,
    (status, value) => settleCompensationResponse(status, value, expected),
  );
}

export function createBrowserFinanceWithdrawalsAndRefunds(
  identityOrigin: string,
  wltOrigin: string,
  session: BrowserIdentitySession,
) {
  const access = createBrowserFinancialAccess(identityOrigin, wltOrigin, session, ["operator"]);
  return Object.freeze({
    readWithdrawal(withdrawalId: string, signal: AbortSignal) {
      if (!fundingIdValid(withdrawalId)) throw new WltReadError(400);
      const path = wltOperations.getOperatorCustomerManualWithdrawal.path.replace("{withdrawalId}", withdrawalId);
      return access.execute("getOperatorCustomerManualWithdrawal", signal, (grant, lifetime, dispatch) =>
        readBrowserOwner(wltOrigin, grant, "operator", path, lifetime, (v) => parseCustomerManualWithdrawalReadback(v, withdrawalId), undefined, dispatch),
      );
    },
    recordWithdrawalEvent(withdrawalId: string, input: CustomerManualWithdrawalEventInput, signal: AbortSignal) {
      if (!fundingIdValid(withdrawalId)) throw new WltReadError(400);
      const prepared = prepareCustomerManualWithdrawalEventInput(input);
      const expected = {
        withdrawalId,
        stage: prepared.stage,
        operationId: prepared.operationId,
        customerActorId: prepared.customerActorId,
        amountYer: prepared.amountYer,
      };
      const path = wltOperations.recordOperatorCustomerManualWithdrawalEvent.path.replace("{withdrawalId}", withdrawalId);
      return access.execute("recordOperatorCustomerManualWithdrawalEvent", signal, (grant, lifetime, dispatch) =>
        requestIsolatedAgreementCommand(wltOrigin, grant, path, JSON.stringify(prepared), lifetime,
          (status, value) => settleWithdrawalResponse(status, value, expected), "operator", dispatch),
      );
    },
    listOrderCompensations(orderId: string, signal: AbortSignal) {
      if (!fundingIdValid(orderId)) throw new WltReadError(400);
      const path = wltOperations.listOperatorOrderRefundCompensations.path.replace("{orderId}", orderId);
      return access.execute("listOperatorOrderRefundCompensations", signal, (grant, lifetime, dispatch) =>
        readBrowserOwner(wltOrigin, grant, "operator", path, lifetime, (v) => parseOrderRefundCompensationsReadback(v, orderId), undefined, dispatch),
      );
    },
    recordOrderCompensation(orderId: string, input: OrderRefundCompensationInput, signal: AbortSignal) {
      if (!fundingIdValid(orderId)) throw new WltReadError(400);
      const prepared = prepareOrderRefundCompensationInput(input);
      const expected = {
        adjustmentId: prepared.adjustmentId,
        orderId,
        orderLineId: prepared.orderLineId,
        customerActorId: prepared.customerActorId,
        compensatedAmountYer: prepared.compensatedAmountYer,
      };
      const path = wltOperations.recordOperatorOrderRefundCompensation.path.replace("{orderId}", orderId);
      return access.execute("recordOperatorOrderRefundCompensation", signal, (grant, lifetime, dispatch) =>
        requestIsolatedAgreementCommand(wltOrigin, grant, path, JSON.stringify(prepared), lifetime,
          (status, value) => settleCompensationResponse(status, value, expected), "operator", dispatch),
      );
    },
  });
}
