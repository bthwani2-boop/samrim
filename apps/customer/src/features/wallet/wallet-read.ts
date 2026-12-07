import { withVerifiedNativeCustomerRead } from "../access/customer-session-transport";
import { customerOwnerConfiguration } from "../access/owner-configuration";
import { createNativeWalletReaders } from "./wallet-read-operations";

export const { readVerifiedWallet, readVerifiedWalletTransactions, readOrderPayment } =
  createNativeWalletReaders(customerOwnerConfiguration.nativeWltOrigin, withVerifiedNativeCustomerRead);
