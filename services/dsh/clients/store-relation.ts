// The DSH Store commercial relationship, not a sales channel or authority.
export type StoreRelation = "DIRECT" | "MARKETPLACE";

export function isStoreRelation(value: unknown): value is StoreRelation {
  return value === "DIRECT" || value === "MARKETPLACE";
}
