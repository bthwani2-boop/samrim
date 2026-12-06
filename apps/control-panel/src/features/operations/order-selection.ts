import { isOrderId, isPublicId } from "@bthwani/dsh";
import { admitsRouteQuery, type RouteQuery } from "../route-admission/query.ts";

type OrderSelection =
  | { kind: "empty" }
  | { kind: "invalid" }
  | { kind: "needs-store"; orderId: string }
  | { kind: "selected"; orderId: string; storeId: string };

/** Admit the complete URL record before reading or reflecting any selector. */
export function parseOrderSelection(input: unknown): OrderSelection {
  if (!admitsRouteQuery(input, ["orderId", "storeId"])) return { kind: "invalid" };
  const query = input as RouteQuery;
  const hasOrder = Object.hasOwn(query, "orderId");
  const hasStore = Object.hasOwn(query, "storeId");
  if (!hasOrder && !hasStore) return { kind: "empty" };
  const { orderId, storeId } = query;
  if (!hasOrder || !isOrderId(orderId)) return { kind: "invalid" };
  if (!hasStore) return { kind: "needs-store", orderId };
  return isPublicId(storeId) ? { kind: "selected", orderId, storeId } : { kind: "invalid" };
}

/** The native detail route preserves an issued order link without inventing Store scope. */
export function orderPreparationHref(orderId: unknown, input: unknown): string | null {
  if (!admitsRouteQuery(input, ["storeId"])) return null;
  const query = input as RouteQuery;
  const selection = parseOrderSelection({ orderId, ...query });
  if (selection.kind !== "needs-store" && selection.kind !== "selected") return null;
  const params = new URLSearchParams({ orderId: selection.orderId });
  if (selection.kind === "selected") params.set("storeId", selection.storeId);
  return `/operations?${params.toString()}`;
}
