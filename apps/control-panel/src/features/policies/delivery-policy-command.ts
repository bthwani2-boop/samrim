import { type CityDeliveryPolicyChange, isPublicId, prepareCityDeliveryPolicyChange } from "@bthwani/dsh";
import { parseJSONDocument } from "@bthwani/http-json";
import { isIdentityActorId } from "@bthwani/identity";

type RecoveryStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function key(city: string, actor: string): string {
  if (!isPublicId(city) || !isIdentityActorId(actor)) throw new Error("INVALID_DELIVERY_POLICY_SCOPE");
  return `bthwani:delivery-policy:pending:${encodeURIComponent(actor)}:${city}`;
}

// The original command survives unknown effects and remains scoped to its actor
// and city. Admit the full stored document before interpreting its values.
export function readPendingDeliveryPolicy(storage: RecoveryStorage, city: string, actor: string): CityDeliveryPolicyChange | null {
  const raw = storage.getItem(key(city, actor));
  return raw === null ? null : prepareCityDeliveryPolicyChange(parseJSONDocument(raw, "integer"));
}

export function savePendingDeliveryPolicy(storage: RecoveryStorage, city: string, actor: string, value: CityDeliveryPolicyChange): CityDeliveryPolicyChange {
  const scope = key(city, actor);
  const next = prepareCityDeliveryPolicyChange(value);
  const previous = readPendingDeliveryPolicy(storage, city, actor);
  if (previous && JSON.stringify(previous) !== JSON.stringify(next)) throw new Error("PENDING_DELIVERY_POLICY_EXISTS");
  storage.setItem(scope, JSON.stringify(next));
  return next;
}

export function clearPendingDeliveryPolicy(storage: RecoveryStorage, city: string, actor: string, value: CityDeliveryPolicyChange): void {
  const scope = key(city, actor);
  const previous = readPendingDeliveryPolicy(storage, city, actor);
  if (!previous || JSON.stringify(previous) !== JSON.stringify(prepareCityDeliveryPolicyChange(value))) {
    throw new Error("PENDING_DELIVERY_POLICY_CHANGED");
  }
  storage.removeItem(scope);
}
