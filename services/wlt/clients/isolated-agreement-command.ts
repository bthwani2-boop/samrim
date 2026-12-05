import { isPublicId } from "@bthwani/dsh";
import { type BrowserIdentitySession, createBrowserIdentitySession, identitySessionExpiryMilliseconds, isIdentityActorId } from "@bthwani/identity";
import { type AgreementCollector, agreementCollectors, agreementFulfillmentFrom, agreementMember, type FulfillmentMode, parseCommercialAgreementReview } from "./commercial-agreement.ts";
import { WltReadError } from "./errors.ts";
import { wltOperations } from "./generated/wlt-operations.ts";
import { admitAgreementCommandConnection, browserWalletOriginAdmitted, commonOwnerRejectionCode, readBrowserOwner, requestIsolatedAgreementCommand } from "./transport.ts";
import { exactRecord, fundingIdValid, int64YerValid } from "./validation.ts";

type MerchantDecision = "ACCEPTED" | "DECLINED";
type FinanceDecision = "FINANCE_APPROVED" | "FINANCE_REJECTED";
type Decision = MerchantDecision | FinanceDecision;
type Outcome = "NOT_SENT" | "REJECTED" | "UNCONFIRMED";

export type AgreementDecisionInput<D extends Decision = Decision> = Readonly<{
  version: number;
  proposalOperationId: string;
  operationId: string;
  decision: D;
  reason: string;
}>;

export type AgreementProposalInput = Readonly<{
  expectedVersion: number;
  operationId: string;
  collector: AgreementCollector;
  fulfillmentModes: readonly FulfillmentMode[];
  proposedEffectiveAt: string;
  reason: string;
} & (
  { feeModel: "COMMISSION"; commissionBasisPoints: number; subscriptionAmountYer?: null; subscriptionPeriodDays?: null } |
  { feeModel: "SUBSCRIPTION"; commissionBasisPoints?: null; subscriptionAmountYer: string; subscriptionPeriodDays: number }
)>;

type AgreementReceipt = Readonly<{
  storeId: string;
  version: number;
  operationId: string;
  state: "RECORDED" | "REPLAYED";
}>;

export type AgreementDecisionReceipt = AgreementReceipt & Readonly<{ proposalOperationId: string }>;
export type AgreementProposalReceipt = AgreementReceipt;

export class WltDecisionError extends Error {
  constructor(readonly outcome: Outcome, readonly status: number) {
    super(outcome === "UNCONFIRMED"
      ? "Agreement decision unconfirmed; reconcile the same operation and payload"
      : "Agreement decision not admitted");
    this.name = "WltDecisionError";
  }
}

export class WltProposalError extends Error {
  constructor(readonly outcome: Outcome, readonly status: number) {
    super(outcome === "UNCONFIRMED"
      ? "Agreement proposal unconfirmed; reconcile the same operation and payload"
      : "Agreement proposal not admitted");
    this.name = "WltProposalError";
  }
}

type CommandError = typeof WltDecisionError | typeof WltProposalError;
type DecisionOperation = typeof wltOperations.recordIsolatedMerchantAgreementDecision |
  typeof wltOperations.recordIsolatedFinanceAgreementDecision;
type CommandOperation = DecisionOperation | typeof wltOperations.recordIsolatedFinanceAgreementProposal;


const proposalInstant = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.([0-9]{1,6}0*))?(Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])$/;

function validProposalInstant(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = proposalInstant.exec(value);
  if (!match || match[0] !== value) return false;
  const [, stamp = "", fraction = "", zone = ""] = match;

  // Validate whole seconds independently; Date truncates microsecond precision.
  const local = Date.parse(stamp.concat("Z"));
  if (!Number.isFinite(local) || new Date(local).toISOString().slice(0, 19) !== stamp) return false;
  const instant = new Date(stamp + zone);
  const year = instant.getUTCFullYear();
  return year >= 1 && year <= 9999 &&
    (instant.toISOString() !== "0001-01-01T00:00:00.000Z" || /[1-9]/.test(fraction));
}

function validReason(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && Array.from(value).length <= 300 &&
    !/^\p{White_Space}|\p{White_Space}$|[\p{Cc}\p{Cs}]/u.test(value);
}

const decisionFields = ["version", "proposalOperationId", "decision", "reason"] as const;

function admitDecisionTerms<D extends Decision>(fields: Record<string, unknown>, choices: readonly D[]): Omit<AgreementDecisionInput<D>, "operationId"> {
  const { version, proposalOperationId, decision, reason } = fields;
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1 ||
      !fundingIdValid(proposalOperationId) || !agreementMember(decision, choices) || !validReason(reason)) {
    throw new WltDecisionError("NOT_SENT", 400);
  }
  return Object.freeze({ version, proposalOperationId, decision, reason });
}

function admitDecision<D extends Decision>(input: unknown, choices: readonly D[]): AgreementDecisionInput<D> {
  try {
    const fields = exactRecord(input, [...decisionFields, "operationId"]);
    const terms = admitDecisionTerms(fields, choices);
    const { operationId } = fields;
    if (!fundingIdValid(operationId)) throw new WltDecisionError("NOT_SENT", 400);
    return Object.freeze({ ...terms, operationId });
  } catch {
    throw new WltDecisionError("NOT_SENT", 400);
  }
}

// Freeze the admitted decision before asynchronous recovery can compute its
// fingerprint or resolve the operation ID of an interrupted command.
export function prepareMerchantAgreementDecisionDraft(input: unknown): Omit<AgreementDecisionInput<MerchantDecision>, "operationId"> {
  try {
    return admitDecisionTerms(exactRecord(input, decisionFields), ["ACCEPTED", "DECLINED"]);
  } catch {
    throw new WltDecisionError("NOT_SENT", 400);
  }
}

export function prepareMerchantAgreementDecision(input: unknown): AgreementDecisionInput<MerchantDecision> {
  return admitDecision(input, ["ACCEPTED", "DECLINED"]);
}

export function prepareFinanceAgreementProposal(input: unknown): AgreementProposalInput {
  try {
    const {
      expectedVersion, operationId, feeModel, collector, fulfillmentModes, proposedEffectiveAt, reason,
      commissionBasisPoints, subscriptionAmountYer, subscriptionPeriodDays,
    } = exactRecord(
      input,
      ["expectedVersion", "operationId", "feeModel", "collector", "fulfillmentModes", "proposedEffectiveAt", "reason"],
      ["commissionBasisPoints", "subscriptionAmountYer", "subscriptionPeriodDays"],
    );

    if (typeof expectedVersion === "number" && Number.isSafeInteger(expectedVersion) &&
      expectedVersion >= 0 && expectedVersion < Number.MAX_SAFE_INTEGER && fundingIdValid(operationId) &&
      agreementMember(collector, agreementCollectors) && validProposalInstant(proposedEffectiveAt) &&
      validReason(reason)) {
      const common = {
        expectedVersion, operationId, collector,
        fulfillmentModes: Object.freeze(agreementFulfillmentFrom(fulfillmentModes)),
        proposedEffectiveAt, reason,
      };

      if (feeModel === "COMMISSION" && typeof commissionBasisPoints === "number" &&
        Number.isInteger(commissionBasisPoints) && commissionBasisPoints >= 0 && commissionBasisPoints <= 10000 &&
        subscriptionAmountYer == null && subscriptionPeriodDays == null) {
        return Object.freeze({ ...common, feeModel, commissionBasisPoints });
      }
      if (feeModel === "SUBSCRIPTION" && commissionBasisPoints == null &&
        int64YerValid(subscriptionAmountYer, true) && typeof subscriptionPeriodDays === "number" &&
        Number.isInteger(subscriptionPeriodDays) && subscriptionPeriodDays > 0 && subscriptionPeriodDays <= 2147483647) {
        return Object.freeze({ ...common, feeModel, subscriptionAmountYer, subscriptionPeriodDays });
      }
    }
  } catch {
    // Reject invalid records, amounts, and fulfillment modes before transport.
  }
  throw new WltProposalError("NOT_SENT", 400);
}

function admitConnection(origin: string, bearer: string, storeId: string, operation: CommandOperation, ErrorType: CommandError): void {
  if (!isPublicId(storeId)) throw new ErrorType("NOT_SENT", 400);
  try {
    admitAgreementCommandConnection(origin, bearer, operation.path.replace("{storeID}", storeId));
  } catch (error) {
    throw new ErrorType("NOT_SENT", error instanceof WltReadError ? error.status : 503);
  }
}

// Only an exact receipt or a recognized owner rejection resolves a command.
// Unknown outcomes preserve the caller's operation identity and payload.
async function submit<T extends Omit<AgreementReceipt, "state">>(
  operation: CommandOperation, origin: string, bearer: string, expected: T,
  command: AgreementDecisionInput | AgreementProposalInput, signal: AbortSignal,
  ErrorType: CommandError, conflict: string, browserRole?: "merchant" | "operator",
): Promise<Readonly<T & Pick<AgreementReceipt, "state">>> {
  if (signal.aborted) throw new ErrorType("NOT_SENT", 503);
  try {
    const { status, value } = await requestIsolatedAgreementCommand(
      origin, bearer, operation.path.replace("{storeID}", expected.storeId), JSON.stringify(command), signal, browserRole,
    );

    if (status === 200) {
      return confirmReceipt(value, expected);
    } else {
      const code = status === 409 ? conflict : commonOwnerRejectionCode(status);
      if (code && exactRecord(value, ["error"]).error === code) {
        throw new ErrorType("REJECTED", status);
      }
    }
  } catch (error) {
    if (error instanceof ErrorType) throw error;
  }
  throw new ErrorType("UNCONFIRMED", 503);
}

function confirmReceipt<T extends Omit<AgreementReceipt, "state">>(value: unknown, expected: T): Readonly<T & Pick<AgreementReceipt, "state">> {
  const receipt = exactRecord(value, [...Object.keys(expected), "state"]);
  if (!Object.entries(expected).every(([key, field]) => receipt[key] === field) ||
      (receipt.state !== "RECORDED" && receipt.state !== "REPLAYED")) throw new WltReadError(502);
  return Object.freeze({ ...expected, state: receipt.state });
}

export function confirmMerchantAgreementDecision(value: unknown, storeId: string, command: AgreementDecisionInput<MerchantDecision>): AgreementDecisionReceipt {
  const { operationId, proposalOperationId, version } = command;
  return confirmReceipt(value, { storeId, operationId, proposalOperationId, version });
}

async function recordDecision<D extends Decision>(
  operation: DecisionOperation, choices: readonly D[], origin: string,
  bearer: string, storeId: string, input: AgreementDecisionInput<D>, signal: AbortSignal,
): Promise<AgreementDecisionReceipt> {
  admitConnection(origin, bearer, storeId, operation, WltDecisionError);
  const command = admitDecision(input, choices);
  return submit(operation, origin, bearer, {
    storeId,
    version: command.version,
    proposalOperationId: command.proposalOperationId,
    operationId: command.operationId,
  }, command, signal, WltDecisionError, "DECISION_CONFLICT");
}

// Authenticated isolated development proposal; no financial activation authority.
export async function recordIsolatedFinanceAgreementProposal(
  origin: string, bearer: string, storeId: string, input: AgreementProposalInput, signal: AbortSignal,
): Promise<AgreementProposalReceipt> {
  admitConnection(origin, bearer, storeId, wltOperations.recordIsolatedFinanceAgreementProposal, WltProposalError);
  const command = prepareFinanceAgreementProposal(input);
  return submit(wltOperations.recordIsolatedFinanceAgreementProposal, origin, bearer, {
    storeId,
    version: command.expectedVersion + 1,
    operationId: command.operationId,
  }, command, signal, WltProposalError, "PROPOSAL_CONFLICT");
}

export function recordIsolatedMerchantAgreementDecision(
  origin: string, bearer: string, storeId: string, input: AgreementDecisionInput<MerchantDecision>, signal: AbortSignal,
): Promise<AgreementDecisionReceipt> {
  return recordDecision(wltOperations.recordIsolatedMerchantAgreementDecision, ["ACCEPTED", "DECLINED"],
    origin, bearer, storeId, input, signal);
}

export function recordIsolatedFinanceAgreementDecision(
  origin: string, bearer: string, storeId: string, input: AgreementDecisionInput<FinanceDecision>, signal: AbortSignal,
): Promise<AgreementDecisionReceipt> {
  return recordDecision(wltOperations.recordIsolatedFinanceAgreementDecision, ["FINANCE_APPROVED", "FINANCE_REJECTED"],
    origin, bearer, storeId, input, signal);
}

export function prepareFinanceAgreementDecision(input: unknown): AgreementDecisionInput<"FINANCE_APPROVED" | "FINANCE_REJECTED"> {
  return admitDecision(input, ["FINANCE_APPROVED", "FINANCE_REJECTED"]);
}

type AgreementRole = "merchant" | "operator";
type BrowserReview = "getOwnedMerchantCommercialAgreementReview" | "getOperatorCommercialAgreementReview";
type BrowserCommand = "recordIsolatedMerchantAgreementDecision" | "recordIsolatedFinanceAgreementProposal" | "recordIsolatedFinanceAgreementDecision";

/** One family-bound agreement transport for consent, proposals and Finance
 * decisions. Identity owns grants; WLT owns permission and durable effects.
 * No native credential, automatic retry, or relay fallback is admitted. */
function browserAgreementOwner(identityOrigin: string, wltOrigin: string, session: BrowserIdentitySession, expectedRole: AgreementRole) {
  const { actorId, role, familyId, sessionExpiresAt } = session;
  if (!isIdentityActorId(actorId) || role !== expectedRole) throw new WltReadError(401);
  const family = Object.freeze({ actorId, familyId });
  const identity = createBrowserIdentitySession(identityOrigin, expectedRole);
  const expiry = identitySessionExpiryMilliseconds(sessionExpiresAt);
  const configured = () => expiry !== null && expiry > Date.now() &&
    identity.configured() && browserWalletOriginAdmitted(wltOrigin, expectedRole);

  async function current(signal: AbortSignal, grantExpiry: number) {
    signal.throwIfAborted();
    const observed = await identity.observe(signal, family);
    signal.throwIfAborted();
    const observedExpiry = observed.session && identitySessionExpiryMilliseconds(observed.session.sessionExpiresAt);
    if (!observed.enabled || !observedExpiry || observedExpiry <= Date.now() ||
        expiry === null || expiry <= Date.now() || grantExpiry <= Date.now()) throw new WltReadError(401);
  }

  return {
    async review(operation: BrowserReview, storeId: string, signal: AbortSignal) {
      if (!isPublicId(storeId)) throw new WltReadError(400);
      if (!configured()) throw new WltReadError(503);
      const { grant, expiresAt } = await identity.authorizeOwner(signal, family, operation);
      let value: ReturnType<typeof parseCommercialAgreementReview> | undefined;
      let failure: unknown;
      try {
        value = parseCommercialAgreementReview(await readBrowserOwner(wltOrigin, grant, expectedRole,
          wltOperations[operation].path.replace("{storeID}", storeId), signal), storeId);
      } catch (error) { failure = error; }
      await current(signal, expiresAt);
      if (!value) throw failure;
      return value;
    },
    async command<T extends Omit<AgreementReceipt, "state">>(
      operation: BrowserCommand, expected: T, command: AgreementDecisionInput | AgreementProposalInput,
      signal: AbortSignal, admitted: () => boolean, ErrorType: CommandError, conflict: string,
    ): Promise<Readonly<T & Pick<AgreementReceipt, "state">>> {
      if (!isPublicId(expected.storeId)) throw new ErrorType("NOT_SENT", 400);
      let grant: string, expiresAt: number;
      try {
        if (!configured() || signal.aborted || !admitted()) throw new WltReadError(503);
        ({ grant, expiresAt } = await identity.authorizeOwner(signal, family, operation));
        if (!configured() || signal.aborted || !admitted() || expiresAt <= Date.now()) throw new WltReadError(503);
      } catch {
        throw new ErrorType("NOT_SENT", 503);
      }
      let receipt: Readonly<T & Pick<AgreementReceipt, "state">>;
      try {
        receipt = await submit(wltOperations[operation], wltOrigin, grant, expected,
          command, signal, ErrorType, conflict, expectedRole);
      } catch (error) {
        // Even a rejection belongs to the initiating family.
        try { await current(signal, expiresAt); if (!admitted()) throw new WltReadError(401); }
        catch { throw new ErrorType("UNCONFIRMED", 503); }
        throw error;
      }
      try { await current(signal, expiresAt); if (!admitted()) throw new WltReadError(401); }
      catch { throw new ErrorType("UNCONFIRMED", 503); }
      return receipt;
    },
  };
}

export function createBrowserMerchantAgreement(identityOrigin: string, wltOrigin: string, session: BrowserIdentitySession) {
  const owner = browserAgreementOwner(identityOrigin, wltOrigin, session, "merchant");
  return {
    review: (storeId: string, signal: AbortSignal) => owner.review("getOwnedMerchantCommercialAgreementReview", storeId, signal),
    async decide(storeId: string, input: AgreementDecisionInput<MerchantDecision>, signal: AbortSignal, admitted: () => boolean) {
      const command = prepareMerchantAgreementDecision(input);
      return owner.command("recordIsolatedMerchantAgreementDecision",
        { storeId, version: command.version, proposalOperationId: command.proposalOperationId, operationId: command.operationId },
        command, signal, admitted, WltDecisionError, "DECISION_CONFLICT");
    },
  };
}

export function createBrowserFinanceAgreement(identityOrigin: string, wltOrigin: string, session: BrowserIdentitySession) {
  const owner = browserAgreementOwner(identityOrigin, wltOrigin, session, "operator");
  return {
    review: (storeId: string, signal: AbortSignal) => owner.review("getOperatorCommercialAgreementReview", storeId, signal),
    async propose(storeId: string, input: AgreementProposalInput, signal: AbortSignal, admitted: () => boolean) {
      const command = prepareFinanceAgreementProposal(input);
      return owner.command("recordIsolatedFinanceAgreementProposal",
        { storeId, version: command.expectedVersion + 1, operationId: command.operationId },
        command, signal, admitted, WltProposalError, "PROPOSAL_CONFLICT");
    },
    async decide(storeId: string, input: AgreementDecisionInput<FinanceDecision>, signal: AbortSignal, admitted: () => boolean) {
      const command = prepareFinanceAgreementDecision(input);
      return owner.command("recordIsolatedFinanceAgreementDecision",
        { storeId, version: command.version, proposalOperationId: command.proposalOperationId, operationId: command.operationId },
        command, signal, admitted, WltDecisionError, "DECISION_CONFLICT");
    },
  };
}
