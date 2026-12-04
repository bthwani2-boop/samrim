import { isIdentityActorId } from "@bthwani/identity";
import { WltReadError } from "./errors.ts";
import { wltOperations } from "./generated/wlt-operations.ts";
import { readOwner } from "./transport.ts";
import type { CaptainPersonalFundingBalance, CustomerWalletBalance } from "./types.ts";
import { aggregateYerValid, exactRecord } from "./validation.ts";

export function parseCustomerWalletBalance(value: unknown): CustomerWalletBalance {
  const { actorId, currency, balanceYer, availableYer } =
    exactRecord(value, ["actorId", "currency", "balanceYer", "availableYer"]);
  if (!isIdentityActorId(actorId) || currency !== "YER" ||
      !aggregateYerValid(balanceYer) || !aggregateYerValid(availableYer) ||
      BigInt(availableYer) > BigInt(balanceYer)) throw new WltReadError(502);
  return { actorId, currency, balanceYer, availableYer };
}

export function parseCaptainPersonalFundingBalance(value: unknown): CaptainPersonalFundingBalance {
  const { actorId, currency, postedPersonalFundingYer } =
    exactRecord(value, ["actorId", "currency", "postedPersonalFundingYer"]);
  if (!isIdentityActorId(actorId) || currency !== "YER" ||
      !aggregateYerValid(postedPersonalFundingYer)) throw new WltReadError(502);
  return { actorId, currency, postedPersonalFundingYer };
}

export async function readCurrentCaptainPersonalFunding(
  origin: string, bearer: string, expectedActorId: string, signal: AbortSignal,
): Promise<CaptainPersonalFundingBalance> {
  if (!isIdentityActorId(expectedActorId)) throw new WltReadError(400);
  const operation = wltOperations.getCurrentCaptainPersonalFundingBalance;
  const balance = parseCaptainPersonalFundingBalance(await readOwner(origin, bearer, operation.method, operation.path, signal));
  if (balance.actorId !== expectedActorId) throw new WltReadError(502);
  return balance;
}

export async function readCurrentCustomerWallet(
  origin: string, bearer: string, expectedActorId: string, signal: AbortSignal,
): Promise<CustomerWalletBalance> {
  if (!isIdentityActorId(expectedActorId)) throw new WltReadError(400);
  const operation = wltOperations.getCurrentCustomerWalletBalance;
  const balance = parseCustomerWalletBalance(await readOwner(origin, bearer, operation.method, operation.path, signal));
  if (balance.actorId !== expectedActorId) throw new WltReadError(502);
  return balance;
}
