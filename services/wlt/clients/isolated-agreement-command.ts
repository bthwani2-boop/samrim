import { isPublicId } from "@bthwani/dsh";
import { captureJsonRecord } from "@bthwani/http-json";
import type { BrowserIdentitySession } from "@bthwani/identity";
import { type AgreementDecisionInput, type AgreementProposalInput, admitDecision, type Decision, type FinanceDecision, type MerchantDecision, prepareFinanceAgreementDecision, prepareFinanceAgreementProposal, prepareMerchantAgreementDecision } from "./agreement-command-input.ts";
import { createBrowserFinancialAccess } from "./browser-financial-access.ts";
import { parseCommercialAgreementReview } from "./commercial-agreement.ts";
import { WltDecisionError, WltProposalError, WltReadError } from "./errors.ts";
import { wltOperations } from "./generated/wlt-operations.ts";
import { admitAgreementCommandConnection } from "./request-admission.ts";
import { commonOwnerRejectionCode, readBrowserOwner, requestIsolatedAgreementCommand } from "./transport.ts";

type AgreementReceipt = Readonly<{
  storeId: string;
  version: number;
  operationId: string;
  state: "RECORDED" | "REPLAYED";
}>;

export type AgreementDecisionReceipt = AgreementReceipt & Readonly<{ proposalOperationId: string }>;
export type AgreementProposalReceipt = AgreementReceipt;

type CommandError = typeof WltDecisionError | typeof WltProposalError;
type DecisionOperation = typeof wltOperations.recordIsolatedMerchantAgreementDecision |
  typeof wltOperations.recordIsolatedFinanceAgreementDecision;
type CommandOperation = DecisionOperation | typeof wltOperations.recordIsolatedFinanceAgreementProposal;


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
  ErrorType: CommandError, conflict: string, browserRole?: "merchant" | "operator", dispatch?: () => void,
): Promise<Readonly<T & Pick<AgreementReceipt, "state">>> {
  if (signal.aborted) throw new ErrorType("NOT_SENT", 503);
  let sent = false;
  try {
    const { status, value } = await requestIsolatedAgreementCommand(
      origin, bearer, operation.path.replace("{storeID}", expected.storeId), JSON.stringify(command), signal, browserRole, () => {
        dispatch?.();
        sent = true;
      },
    );

    if (status === 200) {
      return confirmReceipt(value, expected);
    } else {
      const code = status === 409 ? conflict : commonOwnerRejectionCode(status);
      if (code && captureJsonRecord(value, ["error"])?.error === code) {
        throw new ErrorType("REJECTED", status);
      }
    }
  } catch (error) {
    if (error instanceof ErrorType) throw error;
  }
  throw new ErrorType(sent ? "UNCONFIRMED" : "NOT_SENT", 503);
}

function confirmReceipt<T extends Omit<AgreementReceipt, "state">>(value: unknown, expected: T): Readonly<T & Pick<AgreementReceipt, "state">> {
  const receipt = captureJsonRecord(value, [...Object.keys(expected), "state"]);
  if (!receipt || !Object.entries(expected).every(([key, field]) => receipt[key] === field) ||
      (receipt.state !== "RECORDED" && receipt.state !== "REPLAYED")) throw new WltReadError(502);
  return Object.freeze({ ...expected, state: receipt.state });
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

type AgreementRole = "merchant" | "operator";
type BrowserReview = "getOwnedMerchantCommercialAgreementReview" | "getOperatorCommercialAgreementReview";
type BrowserCommand = "recordIsolatedMerchantAgreementDecision" | "recordIsolatedFinanceAgreementProposal" | "recordIsolatedFinanceAgreementDecision";

/** One family-bound agreement transport for consent, proposals and Finance
 * decisions. Identity owns grants; WLT owns permission and durable effects.
 * No native credential, automatic retry, or relay fallback is admitted. */
function browserAgreementOwner(identityOrigin: string, wltOrigin: string, session: BrowserIdentitySession, expectedRole: AgreementRole) {
  const { execute } = createBrowserFinancialAccess(identityOrigin, wltOrigin, session, [expectedRole]);
  return {
    async review(operation: BrowserReview, storeId: string, signal: AbortSignal) {
      if (!isPublicId(storeId)) throw new WltReadError(400);
      return execute(operation, signal, async (grant, lifetime, dispatch) =>
        parseCommercialAgreementReview(await readBrowserOwner(wltOrigin, grant, expectedRole,
          wltOperations[operation].path.replace("{storeID}", storeId), lifetime, undefined, dispatch), storeId));
    },
    async command<T extends Omit<AgreementReceipt, "state">>(
      operation: BrowserCommand, expected: T, command: AgreementDecisionInput | AgreementProposalInput,
      signal: AbortSignal, admitted: () => boolean, ErrorType: CommandError, conflict: string,
    ): Promise<Readonly<T & Pick<AgreementReceipt, "state">>> {
      if (!isPublicId(expected.storeId)) throw new ErrorType("NOT_SENT", 400);
      const receipt = await execute(operation, signal,
        (grant, lifetime, dispatch) => submit(wltOperations[operation], wltOrigin, grant, expected,
          command, lifetime, ErrorType, conflict, expectedRole, dispatch), {
          admitted,
          notSent: () => new ErrorType("NOT_SENT", 503),
          unconfirmed: () => new ErrorType("UNCONFIRMED", 503),
        });
      return receipt.value;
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
