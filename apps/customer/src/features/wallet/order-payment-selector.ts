import { isPublicId } from "@bthwani/dsh";

// A checkout receipt supplies the Store and the DSH-generated checkout ID.
export function orderPaymentQuery(storeId: string, checkoutId: string): string | null {
  return isPublicId(storeId) && checkoutId.length === 41 && /^checkout-[a-f0-9]{32}$/.test(checkoutId)
    ? `?storeId=${storeId}&checkoutId=${checkoutId}` : null;
}
