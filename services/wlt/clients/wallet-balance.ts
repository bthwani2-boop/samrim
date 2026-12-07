import { captureJsonRecord } from "@bthwani/http-json";
import { isIdentityActorId } from "@bthwani/identity";
import { WltReadError } from "./errors.ts";
import { aggregateYerValid } from "./financial-domain.ts";
export type CustomerWalletBalance = Readonly<{
  actorId: string;
  currency: "YER";
  balanceYer: string;
  availableYer: string;
}>;
export type CaptainPersonalFundingBalance = Readonly<{
  actorId: string;
  currency: "YER";
  postedPersonalFundingYer: string;
}>;

export function parseCustomerWalletBalance(value: unknown): CustomerWalletBalance {
  const fields = captureJsonRecord(value, ["actorId", "currency", "balanceYer", "availableYer"]);
  if (!fields) throw new WltReadError(502);
  const { actorId, currency, balanceYer, availableYer } = fields;
  if (!isIdentityActorId(actorId) || currency !== "YER" ||
      !aggregateYerValid(balanceYer) || !aggregateYerValid(availableYer) ||
      BigInt(availableYer) > BigInt(balanceYer)) throw new WltReadError(502);
  return Object.freeze({ actorId, currency, balanceYer, availableYer });
}

export function parseCaptainPersonalFundingBalance(value: unknown): CaptainPersonalFundingBalance {
  const fields = captureJsonRecord(value, ["actorId", "currency", "postedPersonalFundingYer"]);
  if (!fields) throw new WltReadError(502);
  const { actorId, currency, postedPersonalFundingYer } = fields;
  if (!isIdentityActorId(actorId) || currency !== "YER" ||
      !aggregateYerValid(postedPersonalFundingYer)) throw new WltReadError(502);
  return Object.freeze({ actorId, currency, postedPersonalFundingYer });
}
