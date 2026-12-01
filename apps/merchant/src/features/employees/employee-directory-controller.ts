import {
  claimEmployeeRegistration, type EmployeeEndState, type EmployeeRecord, type EmployeeRegistrationDraft,
  type EmployeeRegistrationOutcome, type EmployeeRegistrationRecovery, type EmployeeRegistrationRecoveryPort,
  employeeRegistrationErrorOutcome, normalizeEmployeeRegistrationDraft, openEmployeeRegistrationRecovery,
  settleEmployeeRegistration, validEmployeeRegistration,
} from "@bthwani/dsh";
import { IdentityClientError } from "@bthwani/identity";
import type * as EmployeeTransport from "./employee-transport";

type DirectoryView = Readonly<{
  items: readonly EmployeeRecord[];
  cursor: string | null;
  endState: EmployeeEndState | undefined;
  detail: Awaited<ReturnType<typeof EmployeeTransport.readEmployeeDetail>> | null;
  foreground: boolean;
  ready: boolean;
  busy: boolean;
  directoryError: string;
  message: string;
  outcome: EmployeeRegistrationOutcome | null;
  draft: EmployeeRegistrationDraft;
  recovery: EmployeeRegistrationRecovery | null;
  locked: boolean;
}>;
type Request = { controller: AbortController; kind: "read" | "write" };
type Session = { controller: AbortController; request: Request | null; refresh: boolean };
type Mount = { endState: EmployeeEndState | undefined };
const emptyDraft: EmployeeRegistrationDraft = { displayName: "", department: "", jobTitle: "", startDate: "" };
const initialView: DirectoryView = {
  items: [], cursor: null, endState: undefined, detail: null, foreground: false, ready: false, busy: false,
  directoryError: "", message: "", outcome: null, draft: emptyDraft, recovery: null, locked: false,
};
const hiddenDirectory = { items: [], cursor: null, detail: null, ready: false } as const;
const recoveryUnavailable = "تعذر استعادة هوية التسجيل. أعد فتح السجل قبل المتابعة.";
const readUnavailable = "تعذرت قراءة سجل الموظفين أو انتهت صلاحية المتجر. حدّث السجل للقراءة، وأعد فتحه لاستعادة التسجيل.";
const unknown = "لم يصل تأكيد موثوق. أعد المحاولة بالقيم نفسها؛ تُحفظ هوية العملية للاسترداد.";
const confirmed = "أكد DSH حفظ سجل الموظف. لم تُمنح أي صلاحيات دخول.";
const denied = "انتهت الجلسة أو ملكية المتجر. لا يمكن تأكيد التسجيل.";

function proposed(draft: EmployeeRegistrationDraft) {
  return { ...normalizeEmployeeRegistrationDraft(draft), operationId: "00000000-0000-4000-8000-000000000000" };
}

export function createEmployeeDirectoryController({
  actorId, storeId, recoveryPort, readEmployees, readEmployeeDetail, saveEmployee,
}: {
  actorId: string; storeId: string; recoveryPort: EmployeeRegistrationRecoveryPort;
  readEmployees: typeof EmployeeTransport.readEmployees; readEmployeeDetail: typeof EmployeeTransport.readEmployeeDetail; saveEmployee: typeof EmployeeTransport.saveEmployee;
}) {
  let view = initialView;
  let session: Session | null = null;
  let lifetime: Mount | null = null;
  const listeners = new Set<() => void>();
  function notify(next: DirectoryView) {
    view = next;
    for (const listener of listeners) listener();
  }
  function current(s: Session, r?: Request) {
    return session === s && !s.controller.signal.aborted && (!r || s.request === r && !r.controller.signal.aborted);
  }
  function publish(s: Session, changes: Partial<DirectoryView>) {
    if (!current(s)) return false;
    notify({ ...view, ...changes });
    return true;
  }
  function admitted(expected: DirectoryView) {
    return session && current(session) && expected === view && view.ready && !session.request ? session : null;
  }
  function begin(s: Session, kind: Request["kind"]) {
    const r = { controller: new AbortController(), kind };
    s.request = r;
    publish(s, { busy: true, detail: null });
    return r;
  }
  function clearRead(s: Session, r: Request) {
    if (!current(s, r)) return;
    s.request = null;
    publish(s, { busy: false });
  }
  function hideOnReadFailure(s: Session) {
    publish(s, { ...hiddenDirectory, draft: emptyDraft, locked: false, recovery: null, directoryError: readUnavailable });
  }
  async function load(s: Session, endState: EmployeeEndState | undefined, cursor?: string) {
    if (!current(s) || s.request) return;
    const r = begin(s, "read");
    publish(s, { ...(cursor ? {} : hiddenDirectory), endState, directoryError: "" });
    try {
      const page = await readEmployees(actorId, storeId, r.controller.signal, cursor, endState);
      if (current(s, r)) publish(s, { items: cursor ? [...view.items, ...page.items] : page.items, cursor: page.nextCursor, ready: true });
    } catch {
      if (current(s, r)) hideOnReadFailure(s);
    } finally {
      clearRead(s, r);
    }
  }
  async function refresh() {
    const s = session;
    if (!s || !current(s)) return;
    if (s.request?.kind === "write") {
      s.refresh = true;
      publish(s, hiddenDirectory);
      return;
    }
    s.request?.controller.abort();
    s.request = null;
    await load(s, view.endState);
  }
  async function restore(s: Session) {
    try {
      const recovery = await openEmployeeRegistrationRecovery(recoveryPort, "merchant", actorId);
      // A directory denial that occurred during restore may not be undone by it.
      if (!view.directoryError) publish(s, { recovery });
    } catch {
      publish(s, { recovery: null, message: recoveryUnavailable });
    }
  }
  // The mounted view can leave the foreground without losing its scope
  // selector. Retire every request generation and all private projection
  // state together. The shared registration recovery protocol still settles
  // the original operation independently of the retired presentation.
  function retire() {
    const previous = session;
    session = null;
    previous?.controller.abort();
    previous?.request?.controller.abort();
  }
  function suspend() {
    if (!lifetime || !session) return;
    lifetime.endState = view.endState;
    retire();
    notify({ ...initialView, endState: lifetime.endState });
  }
  async function resume() {
    if (!lifetime || session) return;
    const s: Session = { controller: new AbortController(), request: null, refresh: false };
    session = s;
    notify({ ...initialView, foreground: true, endState: lifetime.endState });
    await Promise.all([load(s, view.endState), restore(s)]);
  }
  function mount(foreground = true) {
    if (lifetime) throw new Error("Employee directory already mounted");
    const currentMount: Mount = { endState: undefined };
    lifetime = currentMount;
    if (foreground) void resume();
    else notify(initialView);
    return () => {
      if (lifetime !== currentMount) return;
      lifetime = null;
      retire();
      notify(initialView);
    };
  }
  async function selectFilter(expected: DirectoryView, endState: EmployeeEndState | undefined) {
    const s = admitted(expected);
    if (!s || endState === view.endState) return;
    await load(s, endState);
  }
  async function loadMore(expected: DirectoryView) {
    const s = admitted(expected);
    if (s && view.cursor) await load(s, view.endState, view.cursor);
  }
  async function openDetail(expected: DirectoryView, id: string) {
    const s = admitted(expected);
    if (!s || !view.items.some(item => item.id === id)) return;
    const r = begin(s, "read");
    try {
      const detail = await readEmployeeDetail(actorId, storeId, id, r.controller.signal);
      if (current(s, r)) publish(s, { detail });
    } catch {
      if (current(s, r)) hideOnReadFailure(s);
    } finally {
      clearRead(s, r);
    }
  }
  function closeDetail(expected: DirectoryView) {
    const s = admitted(expected);
    if (s) publish(s, { detail: null });
  }
  function edit(expected: DirectoryView, name: keyof EmployeeRegistrationDraft, value: string) {
    const s = admitted(expected);
    if (s && view.recovery && !view.locked) publish(s, { draft: { ...view.draft, [name]: value }, message: "", outcome: null });
  }
  function canSave(expected: DirectoryView) {
    return !!admitted(expected) && !!expected.recovery && validEmployeeRegistration(proposed(expected.draft));
  }
  async function save(expected: DirectoryView) {
    const s = admitted(expected);
    if (!s || !expected.recovery || !canSave(expected)) return;
    const r = begin(s, "write");
    publish(s, { message: "", outcome: null });
    let reload = false;
    try {
      const claimed = await claimEmployeeRegistration(recoveryPort, expected.recovery, expected.draft, r.controller.signal);
      if (!current(s, r)) return;
      if (claimed.status !== "claimed") {
        const changed = claimed.status === "changed";
        publish(s, {
          recovery: changed ? null : expected.recovery, outcome: "invalid",
          message: changed ? recoveryUnavailable : "راجع بيانات التسجيل وأعد إدخال القيم الأصلية للمحاولة السابقة.",
        });
        return;
      }
      const draft = normalizeEmployeeRegistrationDraft(claimed.input);
      publish(s, { draft, recovery: claimed.recovery, locked: true });
      if (!current(s, r)) return;
      let outcome: EmployeeRegistrationOutcome = "confirmed";
      try { await saveEmployee(actorId, storeId, claimed.input, r.controller.signal); }
      catch (error) {
        outcome = error instanceof IdentityClientError && error.status === 401 && error.code === "UNAUTHORIZED"
          ? "denied" : employeeRegistrationErrorOutcome(error);
      }
      if (outcome === "invalid" && claimed.replay) outcome = "unknown";
      // The returned owner outcome belongs to the dispatched generation, not the
      // currently mounted screen. Reconcile it even after departure.
      let recovery: EmployeeRegistrationRecovery | null;
      try { recovery = await settleEmployeeRegistration(recoveryPort, claimed.recovery, outcome, claimed.replay); }
      catch { recovery = null; }
      if (!current(s, r)) return;
      const terminal = outcome === "denied" || outcome === "conflict";
      reload = outcome === "confirmed";
      publish(s, {
        ...(terminal || reload ? hiddenDirectory : {}),
        recovery: terminal ? null : recovery,
        draft: terminal || reload ? emptyDraft : draft,
        locked: outcome === "unknown" && recovery !== null,
        outcome,
        message: outcome === "confirmed" ? confirmed + (recovery ? "" : " " + recoveryUnavailable)
          : outcome === "denied" ? denied
          : outcome === "conflict" ? "تعارضت هوية التسجيل. أعد فتح السجل للتحقق دون إنشاء محاولة بديلة."
          : !recovery ? recoveryUnavailable
          : outcome === "invalid" ? "راجع بيانات الموظف قبل إعادة التسجيل." : unknown,
      });
    } catch {
      // Claim failures can occur after storage commits. No new operation may be
      // admitted from the now-unverified local snapshot.
      if (current(s, r)) publish(s, { recovery: null, locked: false, message: recoveryUnavailable, outcome: "unknown" });
    } finally {
      if (current(s, r)) {
        s.request = null;
        const refreshRequested = s.refresh;
        s.refresh = false;
        if (view.outcome !== "denied" && view.outcome !== "conflict" && (reload || refreshRequested)) await load(s, view.endState);
        else publish(s, { busy: false });
      }
    }
  }

  return {
    getSnapshot: () => view, getServerSnapshot: () => initialView,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    mount, suspend, resume, refresh, selectFilter, loadMore, openDetail, closeDetail, edit, canSave, save,
  };
}
