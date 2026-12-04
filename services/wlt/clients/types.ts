export interface CustomerWalletBalance {
  actorId: string;
  currency: "YER";
  balanceYer: string;
  availableYer: string;
}
export interface CaptainPersonalFundingBalance {
  actorId: string;
  currency: "YER";
  postedPersonalFundingYer: string;
}
export interface FundingTransaction {
  fundingId: string;
  amountYer: string;
  postedAt: string;
  reversesFundingId?: string;
}
export interface FundingHistory {
  actorId: string;
  currency: "YER";
  items: FundingTransaction[];
  hasMore: boolean;
  nextCursor: string | null;
}
