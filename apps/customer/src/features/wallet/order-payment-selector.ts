import { isPublicId } from "@bthwani/dsh";

// The receipt supplies the Store and DSH-generated checkout ID, not a relay URL.
export function isCheckoutPaymentReference(storeId: string, checkoutId: string): boolean {
  return isPublicId(storeId) && typeof checkoutId === "string" && checkoutId.length === 41 && /^checkout-[a-f0-9]{32}$/.test(checkoutId);
}
