import { type CatalogCategoryChange, type CatalogCategoryReceipt, type CatalogVerticalChange, type CatalogVerticalReceipt, createBrowserOperatorCatalog, DshPublicError, isPublicId, prepareCatalogCategoryChange, prepareCatalogVerticalChange } from "@bthwani/dsh";
import { parseJSONDocument } from "@bthwani/http-json";
import { type BrowserIdentitySession, IdentityClientError, isIdentityActorId } from "@bthwani/identity";
import { useEffect, useRef, useState } from "react";
import { operatorOwnerOrigins } from "../session/operator-browser-session.ts";

type StorageAccess = Pick<Storage, "getItem" | "setItem" | "removeItem">;
type Attempt<C> = Readonly<{ id: string; change: Readonly<C> }>;
type Outcome<R> = { status: "confirmed"; receipt: R } | { status: "rejected" | "denied" | "conflict" | "unknown" };

function catalogCommands<C, R>(actor: string, key: string, prepare: (id: string, input: unknown) => C | undefined,
  execute: (id: string, change: C, signal: AbortSignal) => Promise<{ value: R }>,
  conflictCode: string, missingCode?: string) {
  if (!isIdentityActorId(actor)) throw new Error("INVALID_CATALOG_SCOPE");

  function attemptFrom(value: unknown): Attempt<C> {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("INVALID_CATALOG_ATTEMPT");
    const prototype = Object.getPrototypeOf(value);
    const fields = Object.getOwnPropertyDescriptors(value);
    if ((prototype !== null && prototype !== Object.prototype) || Reflect.ownKeys(fields).length !== 2 ||
      !["id", "change"].every(key => Object.hasOwn(fields, key) && fields[key]?.enumerable &&
        Object.hasOwn(fields[key], "value"))) throw new Error("INVALID_CATALOG_ATTEMPT");
    const id: unknown = fields.id?.value;
    if (!isPublicId(id)) throw new Error("INVALID_CATALOG_ID");
    const command = prepare(id, fields.change?.value);
    if (!command) throw new Error("INVALID_CATALOG_COMMAND");
    return Object.freeze({ id, change: Object.freeze(command) });
  }
  function read(storage: StorageAccess): Attempt<C> | null {
    const raw = storage.getItem(key);
    return raw === null ? null : attemptFrom(parseJSONDocument(raw, "integer"));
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
      const expiresAt = performance.now() + 10_000;
      const lifetime = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
      const current = () => !lifetime.aborted && performance.now() < expiresAt;
      if (!current()) return { status: "unknown" };
      const result = await execute(attempt.id, attempt.change, lifetime);
      if (current()) return { status: "confirmed", receipt: result.value };
    } catch (error) {
      if (!signal.aborted && (error instanceof DshPublicError || error instanceof IdentityClientError)) {
        if ((error.status === 400 && ["INVALID_REQUEST","INVALID_OPERATIONAL_CHANGE"].includes(error.code)) || (missingCode !== undefined && error.status === 404 && error.code === missingCode)) return { status: "rejected" };
        if ((error.status === 401 && ["UNAUTHENTICATED","UNAUTHORIZED"].includes(error.code)) || (error.status === 403 && ["FORBIDDEN","STORE_OPERATION_FORBIDDEN"].includes(error.code))) return { status: "denied" };
        if (error.status === 409 && [conflictCode, "IDEMPOTENCY_KEY_REUSED"].includes(error.code)) return { status: "conflict" };
      }
    }
    return { status: "unknown" };
  }
  return { read, retain, clear, reconcile };
}

export function categoryCommands(session: BrowserIdentitySession, vertical: string) {
  if (!isPublicId(vertical)) throw new Error("INVALID_CATALOG_SCOPE");
  const actor = session.actorId;
  const execute = createBrowserOperatorCatalog(operatorOwnerOrigins.identity, operatorOwnerOrigins.dsh, session);
  return catalogCommands<CatalogCategoryChange, CatalogCategoryReceipt>(actor,
    "bthwani:catalog-category:pending:" + JSON.stringify([actor, vertical]),
    prepareCatalogCategoryChange, (id, change, signal) => execute.changeCategory(signal, vertical, id, change), "CATALOG_CATEGORY_CONFLICT", "STORE_NOT_FOUND");
}
export function verticalCommands(session: BrowserIdentitySession) {
  const actor = session.actorId;
  const execute = createBrowserOperatorCatalog(operatorOwnerOrigins.identity, operatorOwnerOrigins.dsh, session);
  return catalogCommands<CatalogVerticalChange, CatalogVerticalReceipt>(actor,
    "bthwani:catalog-vertical:pending:" + JSON.stringify([actor]),
    prepareCatalogVerticalChange, (id, change, signal) => execute.changeVertical(signal, id, change), "CATALOG_VERTICAL_CONFLICT");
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
