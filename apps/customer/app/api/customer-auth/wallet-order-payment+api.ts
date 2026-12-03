import { handleWalletOwnerRead } from "../../../src/features/wallet/wallet-owner-bff.ts";

export function GET(request: Request): Promise<Response> {
  return handleWalletOwnerRead(request, "order-payment");
}
