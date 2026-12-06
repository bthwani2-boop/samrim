import { withVerifiedNativeCustomerRead } from "../access/customer-session-transport";
import { customerNativeWalletOrigin } from "../access/owner-configuration";
import { createNativeWalletReaders } from "./wallet-read-lifetime";

export const { readVerifiedWallet, readVerifiedWalletTransactions, readOrderPayment } =
  createNativeWalletReaders(customerNativeWalletOrigin, withVerifiedNativeCustomerRead);
