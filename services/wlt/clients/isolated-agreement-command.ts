import { isPublicId } from "@bthwani/dsh";
import { captureJsonRecord } from "@bthwani/http-json";
import type { BrowserIdentitySession } from "@bthwani/identity";
import { type AgreementDecisionInput, type AgreementProposalInput, type FinanceDecision, type MerchantDecision, prepareFinanceAgreementDecision, prepareFinanceAgreementProposal, prepareMerchantAgreementDecision } from "./agreement-command-input.ts";
import { createBrowserFinancialAccess } from "./browser-financial-access.ts";
import { parseCommercialAgreementReview } from "./commercial-agreement.ts";
import { WltDecisionError, WltProposalError, WltReadError } from "./errors.ts";
import { wltOperations } from "./generated/wlt-operations.ts";
import { commonOwnerRejectionCode, readBrowserOwner, requestIsolatedAgreementCommand } from "./transport.ts";

type AgreementReceipt = Readonly<{
  storeId: string;
  version: number;
  operationId: string;
  state: "RECORDED" | "REPLAYED";
}>;

export type AgreementDecisionReceipt = AgreementReceipt & Readonly<{ proposalOperationId: string }>;
export type AgreementProposalReceipt = AgreementReceipt;

type DecisionOperation = "recordIsolatedMerchantAgreementDecision" | "recordIsolatedFinanceAgreementDecision";
type ProposalOperation = "recordIsolatedFinanceAgreementProposal";
type CommandOperation = DecisionOperation | ProposalOperation;
type AgreementRole = "merchant" | "operator";
type BrowserReview = "getOwnedMerchantCommercialAgreementReview" | "getOperatorCommercialAgreementReview";

type NativeConnection = { origin: string; bearer: string };
type BrowserConnection = {
  origin: string;
  role: AgreementRole;
  execute: ReturnType<typeof createBrowserFinancialAccess>["execute"];
  admitted: () => boolean;
};
type CommandConnection = NativeConnection | BrowserConnection;

function confirmReceipt<T extends Omit<AgreementReceipt, "state">>(value: unknown, expected: T): Readonly<T & Pick<AgreementReceipt, "state">> {
  const receipt = captureJsonRecord(value, [...Object.keys(expected), "state"]);
  if (!receipt || !Object.entries(expected).every(([key, field]) => receipt[key] === field) ||
      (receipt.state !== "RECORDED" && receipt.state !== "REPLAYED")) throw new WltReadError(502);
  return Object.freeze({ ...expected, state: receipt.state });
}

// Both transports use the same command preparation and expected receipt.
// Native credentials and browser grants remain separately admitted.
function submit(operation: DecisionOperation, connection: CommandConnection, storeId: string,
  input: AgreementDecisionInput, signal: AbortSignal): Promise<AgreementDecisionReceipt>;
function submit(operation: ProposalOperation, connection: CommandConnection, storeId: string,
  input: AgreementProposalInput, signal: AbortSignal): Promise<AgreementProposalReceipt>;
async function submit(operation: CommandOperation, connection: CommandConnection, storeId: string,
  input: AgreementDecisionInput | AgreementProposalInput, signal: AbortSignal): Promise<AgreementDecisionReceipt | AgreementProposalReceipt> {
  const proposal = operation === "recordIsolatedFinanceAgreementProposal";
  const ErrorType = proposal ? WltProposalError : WltDecisionError;
  const conflict = proposal ? "PROPOSAL_CONFLICT" : "DECISION_CONFLICT";
  const command = proposal ? prepareFinanceAgreementProposal(input)
    : operation === "recordIsolatedMerchantAgreementDecision" ? prepareMerchantAgreementDecision(input)
    : prepareFinanceAgreementDecision(input);
  if (!isPublicId(storeId)) throw new ErrorType("NOT_SENT", 400);
  if (signal.aborted) throw new ErrorType("NOT_SENT", 503);
  const expected = "version" in command
    ? { storeId, version: command.version, proposalOperationId: command.proposalOperationId, operationId: command.operationId }
    : { storeId, version: command.expectedVersion + 1, operationId: command.operationId };
  const path = wltOperations[operation].path.replace("{storeID}", storeId);
  const body = JSON.stringify(command);

  async function send(bearer: string, lifetime: AbortSignal, dispatch?: () => void) {
    if (lifetime.aborted) throw new ErrorType("NOT_SENT", 503);
    let sent = false;
    try {
      const { status, value } = await requestIsolatedAgreementCommand(
        connection.origin, bearer, path, body, lifetime,
        "role" in connection ? connection.role : undefined, () => {
          dispatch?.();
          sent = true;
        });
      if (status === 200) return confirmReceipt(value, expected);
      const code = status === 409 ? conflict : commonOwnerRejectionCode(status);
      if (code && captureJsonRecord(value, ["error"])?.error === code) throw new ErrorType("REJECTED", status);
    } catch (error) {
      if (error instanceof ErrorType) throw error;
      if (!sent && error instanceof WltReadError) throw new ErrorType("NOT_SENT", error.status);
    }
    // Only an exact receipt or a recognized owner rejection settles a command.
    throw new ErrorType(sent ? "UNCONFIRMED" : "NOT_SENT", 503);
  }

  if ("bearer" in connection) return send(connection.bearer, signal);
  const receipt = await connection.execute(operation, signal, send, {
    admitted: connection.admitted,
    notSent: () => new ErrorType("NOT_SENT", 503),
    unconfirmed: () => new ErrorType("UNCONFIRMED", 503),
  });
  return receipt.value;
}

// Authenticated isolated development commands; no financial activation authority.
export function recordIsolatedFinanceAgreementProposal(
  origin: string, bearer: string, storeId: string, input: AgreementProposalInput, signal: AbortSignal,
): Promise<AgreementProposalReceipt> {
  return submit("recordIsolatedFinanceAgreementProposal", { origin, bearer }, storeId, input, signal);
}

export function recordIsolatedMerchantAgreementDecision(
  origin: string, bearer: string, storeId: string, input: AgreementDecisionInput<MerchantDecision>, signal: AbortSignal,
): Promise<AgreementDecisionReceipt> {
  return submit("recordIsolatedMerchantAgreementDecision", { origin, bearer }, storeId, input, signal);
}

export function recordIsolatedFinanceAgreementDecision(
  origin: string, bearer: string, storeId: string, input: AgreementDecisionInput<FinanceDecision>, signal: AbortSignal,
): Promise<AgreementDecisionReceipt> {
  return submit("recordIsolatedFinanceAgreementDecision", { origin, bearer }, storeId, input, signal);
}

function browserAgreementOwner(identityOrigin: string, origin: string, session: BrowserIdentitySession, role: AgreementRole) {
  const { execute } = createBrowserFinancialAccess(identityOrigin, origin, session, [role]);
  return {
    connection: { origin, role, execute },
    async review(operation: BrowserReview, storeId: string, signal: AbortSignal) {
      if (!isPublicId(storeId)) throw new WltReadError(400);
      return execute(operation, signal, async (grant, lifetime, dispatch) =>
        parseCommercialAgreementReview(await readBrowserOwner(origin, grant, role,
          wltOperations[operation].path.replace("{storeID}", storeId), lifetime, undefined, dispatch), storeId));
    },
  };
}

export function createBrowserMerchantAgreement(identityOrigin: string, wltOrigin: string, session: BrowserIdentitySession) {
  const { connection, review } = browserAgreementOwner(identityOrigin, wltOrigin, session, "merchant");
  return {
    review: (storeId: string, signal: AbortSignal) => review("getOwnedMerchantCommercialAgreementReview", storeId, signal),
    decide(storeId: string, input: AgreementDecisionInput<MerchantDecision>, signal: AbortSignal, admitted: () => boolean) {
      return submit("recordIsolatedMerchantAgreementDecision", { ...connection, admitted }, storeId, input, signal);
    },
  };
}

export function createBrowserFinanceAgreement(identityOrigin: string, wltOrigin: string, session: BrowserIdentitySession) {
  const { connection, review } = browserAgreementOwner(identityOrigin, wltOrigin, session, "operator");
  return {
    review: (storeId: string, signal: AbortSignal) => review("getOperatorCommercialAgreementReview", storeId, signal),
    propose(storeId: string, input: AgreementProposalInput, signal: AbortSignal, admitted: () => boolean) {
      return submit("recordIsolatedFinanceAgreementProposal", { ...connection, admitted }, storeId, input, signal);
    },
    decide(storeId: string, input: AgreementDecisionInput<FinanceDecision>, signal: AbortSignal, admitted: () => boolean) {
      return submit("recordIsolatedFinanceAgreementDecision", { ...connection, admitted }, storeId, input, signal);
    },
  };
}
