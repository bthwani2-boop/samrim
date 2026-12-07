import { isPublicId, prepareCityDeliveryPolicyChange } from "@bthwani/dsh";
import { isIdentityActorId } from "@bthwani/identity";
import { createPendingCommandRecovery } from "../command-recovery/pending-command.ts";


function key(city: string, actor: string): string {
  if (!isPublicId(city) || !isIdentityActorId(actor)) throw new Error("INVALID_DELIVERY_POLICY_SCOPE");
  return `bthwani:delivery-policy:pending:${encodeURIComponent(actor)}:${city}`;
}

export function deliveryPolicyRecovery(city: string, actor: string) {
  return createPendingCommandRecovery(key(city, actor), prepareCityDeliveryPolicyChange);
}
