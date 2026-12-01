import { type CatalogCategoryChange, type CatalogCategoryReceipt, type CatalogVerticalChange, type CatalogVerticalReceipt, isPublicId, parseCatalogCategoryReceipt, parseCatalogVerticalReceipt, prepareCatalogCategoryChange, prepareCatalogVerticalChange } from "@bthwani/dsh";
import { readBoundedJSON } from "@bthwani/http-json";
import { isIdentityActorId } from "@bthwani/identity";
import { useEffect, useRef, useState } from "react";

type StorageAccess = Pick<Storage, "getItem" | "setItem" | "removeItem">;
type Attempt<C> = Readonly<{ id: string; change: C }>;
export type CategoryAttempt = Attempt<CatalogCategoryChange>;
export type VerticalAttempt = Attempt<CatalogVerticalChange>;
type Outcome<R> = { status: "confirmed"; receipt: R } | { status: "rejected" | "denied" | "conflict" | "unknown" };

function catalogCommands<C, R>(actor: string, key: string, prepare: (id: string, input: unknown) => C | undefined,
  endpoint: (id: string) => string, parse: (value: unknown, id: string, change: C) => R | undefined,
  conflictCode: string, missingCode?: string) {
  if (!isIdentityActorId(actor)) throw new Error("INVALID_CATALOG_SCOPE");

  function attemptFrom(value: unknown): Attempt<C> {
    if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).length !== 2 || !Object.hasOwn(value, "id") || !Object.hasOwn(value, "change")) throw new Error("INVALID_CATALOG_ATTEMPT");
    const { id, change } = value as Record<string, unknown>;
    if (!isPublicId(id)) throw new Error("INVALID_CATALOG_ID");
    const command = prepare(id, change);
    if (!command) throw new Error("INVALID_CATALOG_COMMAND");
    return { id, change: command };
  }
  function read(storage: StorageAccess): Attempt<C> | null {
    const raw = storage.getItem(key);
    return raw === null ? null : attemptFrom(JSON.parse(raw));
  }
  function retain(storage: StorageAccess, input: Attempt<C>): Attempt<C> {
    const attempt = attemptFrom(input);
    const previous = read(storage);
    if (previous && JSON.stringify(previous) !== JSON.stringify(attempt)) throw new Error("CATALOG_ATTEMPT_PENDING");
    storage.setItem(key, JSON.stringify(attempt));
    return attempt;
  }
  function clear(storage: StorageAccess, input: Attempt<C>) {
    const previous = read(storage);
    if (!previous || JSON.stringify(previous) !== JSON.stringify(attemptFrom(input))) throw new Error("CATALOG_ATTEMPT_CHANGED");
    storage.removeItem(key);
  }
  async function reconcile(input: Attempt<C>, signal: AbortSignal): Promise<Outcome<R>> {
    try {
      const attempt = attemptFrom(input);
      const lifetime = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
      if (lifetime.aborted) return { status: "unknown" };
      const reply = await fetch(endpoint(attempt.id), {
        method: "PUT", credentials: "same-origin", redirect: "error", cache: "no-store", signal: lifetime,
        headers: { "Content-Type": "application/json", "X-BThwani-Operator": encodeURIComponent(actor) },
        body: JSON.stringify(attempt.change),
      });
      const data = await readBoundedJSON(reply, { direction: "response", signal: lifetime, maxBytes: 4096, timeoutMs: 2000 });
      if (lifetime.aborted || !reply.headers.get("Cache-Control")?.split(",").some(value => value.trim().toLowerCase() === "no-store")) return { status: "unknown" };
      if (reply.status === 200) {
        const receipt = parse(data, attempt.id, attempt.change);
        return receipt ? { status: "confirmed", receipt } : { status: "unknown" };
      }
      if (data && typeof data === "object" && Object.keys(data).length === 1 && Object.hasOwn(data, "code")) {
        const code = (data as { code: unknown }).code;
        if ((reply.status === 400 && code === "INVALID_REQUEST") || (missingCode !== undefined && reply.status === 404 && code === missingCode)) return { status: "rejected" };
        if ((reply.status === 401 && code === "UNAUTHORIZED") || (reply.status === 403 && code === "FORBIDDEN")) return { status: "denied" };
        if (reply.status === 409 && code === conflictCode) return { status: "conflict" };
      }
    } catch { /* Unknown effect: keep the original operation. */ }
    return { status: "unknown" };
  }
  return { read, retain, clear, reconcile };
}

export function categoryCommands(actor: string, vertical: string) {
  if (!isPublicId(vertical)) throw new Error("INVALID_CATALOG_SCOPE");
  return catalogCommands<CatalogCategoryChange, CatalogCategoryReceipt>(actor,
    "bthwani:catalog-category:pending:" + JSON.stringify([actor, vertical]),
    prepareCatalogCategoryChange, id => `/api/catalog/verticals/${vertical}/categories/${id}`,
    (value, id, change) => parseCatalogCategoryReceipt(value, actor, vertical, id, change), "CATEGORY_CONFLICT", "VERTICAL_NOT_FOUND");
}
export function verticalCommands(actor: string) {
  return catalogCommands<CatalogVerticalChange, CatalogVerticalReceipt>(actor,
    "bthwani:catalog-vertical:pending:" + JSON.stringify([actor]),
    prepareCatalogVerticalChange, id => `/api/catalog/verticals/${id}`,
    (value, id, change) => parseCatalogVerticalReceipt(value, actor, id, change), "VERTICAL_CONFLICT");
}


/** One UI command lifetime for the two catalog resource types. The selected
 * resource and its version are immutable during an outstanding operation. */
export function useCatalogCommand<C extends { operationId: string }, R>(commands: ReturnType<typeof catalogCommands<C, R>>) {
  const [pending, setPending] = useState<Attempt<C> | null>(null);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [needsRead, setNeedsRead] = useState(false);
  const [message, setMessage] = useState("");
  const [failure, setFailure] = useState("");
  const active = useRef<AbortController | null>(null);
  useEffect(() => {
    try {
      setPending(commands.read(window.sessionStorage));
      setReady(true);
    } catch {
      setFailure("تعذر استرداد العملية السابقة؛ لن يتم إرسال أمر جديد.");
    }
    return () => { active.current?.abort(); active.current = null; };
  }, [commands]);

  function clearMessages() { setMessage(""); setFailure(""); }
  async function save(id: string, draft: C | undefined, describe: (receipt: R) => string) {
    if (!ready || active.current || needsRead || (!pending && !draft)) return;
    const recovering = pending !== null;
    let attempt: Attempt<C>;
    try {
      const command = pending ?? (draft ? { id, change: { ...draft, operationId: crypto.randomUUID() } } : null);
      if (!command) return;
      attempt = commands.retain(window.sessionStorage, command);
    } catch {
      setFailure("تعذر حفظ هوية العملية؛ لم يُرسل أمر جديد.");
      return;
    }
    const controller = new AbortController();
    active.current = controller;
    setBusy(true); setPending(attempt); clearMessages();
    const current = () => active.current === controller && !controller.signal.aborted;
    try {
      const result = await commands.reconcile(attempt, controller.signal);
      if (!current()) return;
      if (result.status === "confirmed") {
        commands.clear(window.sessionStorage, attempt);
        setPending(null); setNeedsRead(true); setMessage(describe(result.receipt));
      } else if (!recovering && result.status !== "unknown") {
        commands.clear(window.sessionStorage, attempt);
        setPending(null); setNeedsRead(true);
        setFailure(result.status === "denied" ? "لم تُثبت صلاحية التعديل." : "رفض DSH العملية أو تغيّر الإصدار؛ أعد القراءة.");
      } else {
        setFailure("لم تتأكد العملية السابقة. احتفظ بالأمر الأصلي وأعد إرساله دون تغيير.");
      }
    } catch {
      if (current()) setFailure("تعذرت المصالحة؛ احتفظ بالأمر الأصلي.");
    } finally {
      if (current()) { active.current = null; setBusy(false); }
    }
  }
  return { pending, ready, busy, needsRead, message, failure, locked: !ready || busy || pending !== null || needsRead, clearMessages, save };
}
