import { type CatalogCategoryChange, type CatalogCategoryReceipt, isPublicId, parseCatalogCategoryReceipt, prepareCatalogCategoryChange } from "@bthwani/dsh";
import { readBoundedJSON } from "@bthwani/http-json";
import { isIdentityActorId } from "@bthwani/identity";

type StorageAccess = Pick<Storage, "getItem" | "setItem" | "removeItem">;
export type CategoryAttempt = Readonly<{ id: string; change: CatalogCategoryChange }>;
type Outcome = { status: "confirmed"; receipt: CatalogCategoryReceipt } | { status: "rejected" | "denied" | "conflict" | "unknown" };

function scopeKey(actor: string, vertical: string) {
  if (!isIdentityActorId(actor) || !isPublicId(vertical)) throw new Error("INVALID_CATEGORY_SCOPE");
  return "bthwani:catalog-category:pending:" + JSON.stringify([actor, vertical]);
}

function attemptFrom(value: unknown): CategoryAttempt {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
    Object.keys(value).length !== 2 || !Object.hasOwn(value, "id") || !Object.hasOwn(value, "change")) throw new Error("INVALID_CATEGORY_ATTEMPT");
  const { id, change } = value as Record<string, unknown>;
  if (!isPublicId(id)) throw new Error("INVALID_CATEGORY_ID");
  const command = prepareCatalogCategoryChange(id, change);
  if (!command) throw new Error("INVALID_CATEGORY_COMMAND");
  return { id, change: command };
}

export function readCategoryAttempt(storage: StorageAccess, actor: string, vertical: string): CategoryAttempt | null {
  const raw = storage.getItem(scopeKey(actor, vertical));
  return raw === null ? null : attemptFrom(JSON.parse(raw));
}
export function retainCategoryAttempt(storage: StorageAccess, actor: string, vertical: string, input: CategoryAttempt): CategoryAttempt {
  const attempt = attemptFrom(input);
  const previous = readCategoryAttempt(storage, actor, vertical);
  if (previous && JSON.stringify(previous) !== JSON.stringify(attempt)) throw new Error("CATEGORY_ATTEMPT_PENDING");
  storage.setItem(scopeKey(actor, vertical), JSON.stringify(attempt));
  return attempt;
}
export function clearCategoryAttempt(storage: StorageAccess, actor: string, vertical: string, input: CategoryAttempt) {
  const previous = readCategoryAttempt(storage, actor, vertical);
  if (!previous || JSON.stringify(previous) !== JSON.stringify(attemptFrom(input))) throw new Error("CATEGORY_ATTEMPT_CHANGED");
  storage.removeItem(scopeKey(actor, vertical));
}

export async function reconcileCategory(actor: string, vertical: string, input: CategoryAttempt, signal: AbortSignal): Promise<Outcome> {
  try {
    scopeKey(actor, vertical);
    const attempt = attemptFrom(input);
    const lifetime = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
    if (lifetime.aborted) return { status: "unknown" };
    const reply = await fetch(`/api/catalog/verticals/${vertical}/categories/${attempt.id}`, {
      method: "PUT", credentials: "same-origin", redirect: "error", cache: "no-store", signal: lifetime,
      headers: { "Content-Type": "application/json", "X-BThwani-Operator": encodeURIComponent(actor) },
      body: JSON.stringify(attempt.change),
    });
    const data = await readBoundedJSON(reply, { direction: "response", signal: lifetime, maxBytes: 4096, timeoutMs: 2000 });
    if (lifetime.aborted || !reply.headers.get("Cache-Control")?.split(",").some(value => value.trim().toLowerCase() === "no-store")) return { status: "unknown" };
    if (reply.status === 200) {
      const receipt = parseCatalogCategoryReceipt(data, actor, vertical, attempt.id, attempt.change);
      return receipt ? { status: "confirmed", receipt } : { status: "unknown" };
    }
    if (data && typeof data === "object" && Object.keys(data).length === 1 && Object.hasOwn(data, "code")) {
      const code = (data as { code: unknown }).code;
      if ((reply.status === 400 && code === "INVALID_REQUEST") || (reply.status === 404 && code === "VERTICAL_NOT_FOUND")) return { status: "rejected" };
      if ((reply.status === 401 && code === "UNAUTHORIZED") || (reply.status === 403 && code === "FORBIDDEN")) return { status: "denied" };
      if (reply.status === 409 && code === "CATEGORY_CONFLICT") return { status: "conflict" };
    }
  } catch { /* Unconfirmed owner effect: keep the original operation. */ }
  return { status: "unknown" };
}
