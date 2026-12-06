import { type CatalogCategoryChange, type CatalogCategoryReceipt, type CatalogVerticalChange, type CatalogVerticalReceipt, createBrowserOperatorCatalog, DshPublicError, dshDevelopmentBrowserOrigin, isPublicId, prepareCatalogCategoryChange, prepareCatalogVerticalChange } from "@bthwani/dsh";
import { captureJsonRecord, createHttpDeadline } from "@bthwani/http-json";
import { type BrowserIdentitySession, IdentityClientError, identityDevelopmentBrowserOrigin, isIdentityActorId } from "@bthwani/identity";
import { useEffect, useRef, useState } from "react";
import { createPendingCommandRecovery } from "../command-recovery/pending-command.ts";

type CatalogResource = "category" | "vertical";
type Attempt<C> = Readonly<{ id: string; change: Readonly<C> }>;
type Refusal = "rejected" | "denied" | "conflict" | "unknown";
type Outcome<R> = { status: "confirmed"; receipt: R } | { status: Refusal };

/** Translate only the admitted refusal of this resource into a UI outcome.
 * DSH owns the operation identity and its durable receipt. A reused identity
 * means the retained request cannot be reconciled with that receipt; it is
 * not a stale resource version and must never release the original command.
 * Identity failures can establish denial, not a DSH resource outcome. */
function catalogRefusal(resource: CatalogResource, error: unknown): Refusal {
  if (!(error instanceof DshPublicError || error instanceof IdentityClientError)) return "unknown";
  const { status, code } = error;
  if ((status === 401 && ["UNAUTHENTICATED", "UNAUTHORIZED"].includes(code)) ||
    (status === 403 && ["FORBIDDEN", "STORE_OPERATION_FORBIDDEN"].includes(code))) return "denied";
  if (!(error instanceof DshPublicError)) return "unknown";
  if (status === 400 && ["INVALID_REQUEST", "INVALID_OPERATIONAL_CHANGE"].includes(code)) return "rejected";
  if (resource === "category" && status === 404 && code === "STORE_NOT_FOUND") return "rejected";
  if (status === 409 && code === (resource === "category" ? "CATALOG_CATEGORY_CONFLICT" : "CATALOG_VERTICAL_CONFLICT")) return "conflict";
  return "unknown";
}

function catalogCommands<C, R>(resource: CatalogResource, actor: string, key: string,
  prepare: (id: string, input: unknown) => C | undefined,
  execute: (id: string, change: C, signal: AbortSignal) => Promise<{ value: R }>) {
  if (!isIdentityActorId(actor)) throw new Error("INVALID_CATALOG_SCOPE");

  function attemptFrom(value: unknown): Attempt<C> {
    const fields = captureJsonRecord(value, ["id", "change"]);
    if (!fields) throw new Error("INVALID_CATALOG_ATTEMPT");
    const id = fields.id;
    if (!isPublicId(id)) throw new Error("INVALID_CATALOG_ID");
    const command = prepare(id, fields.change);
    if (!command) throw new Error("INVALID_CATALOG_COMMAND");
    return Object.freeze({ id, change: Object.freeze(command) });
  }
  const recovery = createPendingCommandRecovery(key, attemptFrom);

  async function reconcile(input: Attempt<C>, signal: AbortSignal): Promise<Outcome<R>> {
    const deadline = createHttpDeadline(10_000);
    const lifetime = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
    const current = () => !lifetime.aborted && deadline.remaining() > 0;
    try {
      const attempt = attemptFrom(input);
      if (!current()) return { status: "unknown" };
      const result = await execute(attempt.id, attempt.change, lifetime);
      return current() ? { status: "confirmed", receipt: result.value } : { status: "unknown" };
    } catch (error) {
      return { status: current() ? catalogRefusal(resource, error) : "unknown" };
    }
  }
  return { ...recovery, reconcile };
}

export function categoryCommands(session: BrowserIdentitySession, vertical: string) {
  if (!isPublicId(vertical)) throw new Error("INVALID_CATALOG_SCOPE");
  const actor = session.actorId;
  const execute = createBrowserOperatorCatalog(identityDevelopmentBrowserOrigin, dshDevelopmentBrowserOrigin, session);
  return catalogCommands<CatalogCategoryChange, CatalogCategoryReceipt>("category", actor,
    "bthwani:catalog-category:pending:" + JSON.stringify([actor, vertical]),
    prepareCatalogCategoryChange, (id, change, signal) => execute.changeCategory(signal, vertical, id, change));
}
export function verticalCommands(session: BrowserIdentitySession) {
  const actor = session.actorId;
  const execute = createBrowserOperatorCatalog(identityDevelopmentBrowserOrigin, dshDevelopmentBrowserOrigin, session);
  return catalogCommands<CatalogVerticalChange, CatalogVerticalReceipt>("vertical", actor,
    "bthwani:catalog-vertical:pending:" + JSON.stringify([actor]),
    prepareCatalogVerticalChange, (id, change, signal) => execute.changeVertical(signal, id, change));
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
