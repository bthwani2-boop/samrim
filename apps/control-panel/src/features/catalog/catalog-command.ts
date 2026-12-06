import { type CatalogCategoryChange, type CatalogCategoryReceipt, type CatalogVerticalChange, type CatalogVerticalReceipt, createBrowserOperatorCatalog, dshDevelopmentBrowserOrigin, isPublicId, prepareCatalogCategoryChange, prepareCatalogVerticalChange } from "@bthwani/dsh";
import { captureJsonRecord } from "@bthwani/http-json";
import { type BrowserIdentitySession, identityDevelopmentBrowserOrigin, isIdentityActorId } from "@bthwani/identity";
import { useEffect, useRef, useState } from "react";
import { dshCommandLifetime } from "../command-recovery/dsh-command-settlement.ts";
import { createPendingCommandRecovery } from "../command-recovery/pending-command.ts";

type CatalogResource = "category" | "vertical";
type Attempt<C> = Readonly<{ id: string; change: Readonly<C> }>;
type Refusal = "rejected" | "denied" | "conflict" | "unknown";
type Outcome<R> = { status: "confirmed"; receipt: R } | { status: Refusal };

function catalogCommands<C, R>(resource: CatalogResource, session: BrowserIdentitySession, key: string,
  prepare: (id: string, input: unknown) => C | undefined,
  execute: (id: string, change: C, signal: AbortSignal) => Promise<{ value: R; expiresAt: number }>) {
  if (!isIdentityActorId(session.actorId)) throw new Error("INVALID_CATALOG_SCOPE");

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

  const scope = resource === "category" ? "catalog-category" : "catalog-vertical";
  const begin = (signal: AbortSignal) => dshCommandLifetime(scope, session, signal);
  async function reconcile(input: Attempt<C>, lifetime: ReturnType<typeof begin>): Promise<Outcome<R>> {
    try {
      if (lifetime.scope !== scope || lifetime.session !== session) return { status: "unknown" };
      const attempt = attemptFrom(input);
      lifetime.requireCurrent();
      const result = await execute(attempt.id, attempt.change, lifetime.signal);
      lifetime.admit(result.expiresAt);
      return { status: "confirmed", receipt: result.value };
    } catch (error) {
      return { status: lifetime.refusal(error).status };
    }
  }
  return { ...recovery, begin, reconcile };
}

export function categoryCommands(session: BrowserIdentitySession, vertical: string) {
  if (!isPublicId(vertical)) throw new Error("INVALID_CATALOG_SCOPE");
  const actor = session.actorId;
  const execute = createBrowserOperatorCatalog(identityDevelopmentBrowserOrigin, dshDevelopmentBrowserOrigin, session);
  return catalogCommands<CatalogCategoryChange, CatalogCategoryReceipt>("category", session,
    "bthwani:catalog-category:pending:" + JSON.stringify([actor, vertical]),
    prepareCatalogCategoryChange, (id, change, signal) => execute.changeCategory(signal, vertical, id, change));
}
export function verticalCommands(session: BrowserIdentitySession) {
  const actor = session.actorId;
  const execute = createBrowserOperatorCatalog(identityDevelopmentBrowserOrigin, dshDevelopmentBrowserOrigin, session);
  return catalogCommands<CatalogVerticalChange, CatalogVerticalReceipt>("vertical", session,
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
      const lifetime = commands.begin(controller.signal);
      const result = await commands.reconcile(attempt, lifetime);
      if (!current()) return;
      if (result.status === "confirmed" && lifetime.current()) {
        commands.clear(window.sessionStorage, attempt);
        setPending(null); setNeedsRead(true); setMessage(describe(result.receipt));
      } else if (!recovering && result.status !== "unknown" && result.status !== "confirmed" && lifetime.current()) {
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
