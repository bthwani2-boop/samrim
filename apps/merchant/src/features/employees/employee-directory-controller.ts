import {
  claimEmployeeRegistration, DshPublicError, type EmployeeEndState, type EmployeeProfileChange, type EmployeeProfileFields, type EmployeeProfileHistory, type EmployeeRecord, type EmployeeRegistrationDraft,
  type EmployeeRegistrationOutcome, type EmployeeRegistrationRecovery, type EmployeeRegistrationRecoveryPort,
  employeeRegistrationErrorOutcome, normalizeEmployeeProfileChange, normalizeEmployeeRegistrationDraft, openEmployeeRegistrationRecovery, parseEmployeeProfileChangeReceipt,
  settleEmployeeRegistration, validEmployeeRegistration,
} from "@bthwani/dsh";
import { IdentityClientError, identitySessionClock, identitySessionExpiryMilliseconds } from "@bthwani/identity";
import { type MerchantStoreVisit, type MerchantWorkspaceAccess, merchantStoreVisit, sameMerchantStoreVisit } from "../access/entry-access";
import type * as EmployeeTransport from "./employee-transport";

type ProfileOutcome = "confirmed" | "denied" | "conflict" | "invalid" | "unknown";
type DirectoryView = Readonly<{
  items: readonly EmployeeRecord[];
  cursor: string | null;
  endState: EmployeeEndState | undefined;
  detail: Awaited<ReturnType<typeof EmployeeTransport.readEmployeeDetail>>["value"] | null;
  profileDraft: EmployeeProfileChange | null;
  profileOutcome: ProfileOutcome | null;
  profileHistory: EmployeeProfileHistory | null;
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
type Session = { scope: MerchantStoreVisit; controller: AbortController; request: Request | null; refresh: boolean; validUntil: number; expiryTimer?: ReturnType<typeof setTimeout> };
type Binding = { source: MerchantWorkspaceAccess; endState: EmployeeEndState | undefined; reconcile: () => Promise<void> | undefined };
const emptyDraft: EmployeeRegistrationDraft = { displayName: "", department: "", jobTitle: "", startDate: "" };
const initialView: DirectoryView = {
  items: [], cursor: null, endState: undefined, detail: null, foreground: false, ready: false, busy: false,
  directoryError: "", message: "", outcome: null, draft: emptyDraft, recovery: null, locked: false,
  profileDraft: null, profileOutcome: null, profileHistory: null,
};
const hiddenDetail = { detail: null, profileDraft: null, profileHistory: null } as const;
const hiddenDirectory = { ...hiddenDetail, items: [], cursor: null, ready: false } as const;
const recoveryUnavailable = "تعذر استعادة هوية التسجيل. أعد فتح السجل قبل المتابعة.";
const readUnavailable = "تعذرت قراءة سجل الموظفين أو انتهت صلاحية المتجر. حدّث السجل للقراءة، وأعد فتحه لاستعادة التسجيل.";
const unknown = "لم يصل تأكيد موثوق. أعد المحاولة بالقيم نفسها؛ تُحفظ هوية العملية للاسترداد.";
const confirmed = "أكد DSH حفظ سجل الموظف. لم تُمنح أي صلاحيات دخول.";
const denied = "انتهت الجلسة أو ملكية المتجر. لا يمكن تأكيد التسجيل.";

function proposed(draft: EmployeeRegistrationDraft) {
  return { ...normalizeEmployeeRegistrationDraft(draft), operationId: "00000000-0000-4000-8000-000000000000" };
}

export function createEmployeeDirectoryController({
  actorId, storeId, recoveryPort, readEmployees, readEmployeeDetail, saveEmployee, readEmployeeHistory, correctEmployeeProfile,
}: {
  actorId: string; storeId: string; recoveryPort: EmployeeRegistrationRecoveryPort;
  readEmployees: typeof EmployeeTransport.readEmployees; readEmployeeDetail: typeof EmployeeTransport.readEmployeeDetail; saveEmployee: typeof EmployeeTransport.saveEmployee;
  readEmployeeHistory: typeof EmployeeTransport.readEmployeeHistory; correctEmployeeProfile: typeof EmployeeTransport.correctEmployeeProfile;
}) {
  let view = initialView;
  let session: Session | null = null;
  let binding: Binding | null = null;
  const listeners = new Set<() => void>();
  function notify(next: DirectoryView) {
    view = next;
    for (const listener of listeners) listener();
  }
  function scope() {
    return binding ? merchantStoreVisit(binding.source.getSnapshot(), actorId, storeId) : null;
  }
  function current(s: Session, r?: Request) {
    const admitted = scope();
    return session === s && sameMerchantStoreVisit(s.scope, admitted) && s.scope.session === admitted?.session &&
      !s.controller.signal.aborted && s.validUntil > identitySessionClock(s.scope.session)() && (!r || s.request === r && !r.controller.signal.aborted);
  }
  // All private directory projections retain the original Identity clock.
  // A fresh complete page can replace old evidence; a composed read cannot.
  function acceptRead<T>(s: Session, r: Request, receipt: Readonly<{ value: T; expiresAt: number }>, replace = false): T {
    const now = identitySessionClock(s.scope.session);
    const expiry = Math.min(identitySessionExpiryMilliseconds(s.scope.session.sessionExpiresAt) ?? 0,
      receipt.expiresAt, replace ? Infinity : s.validUntil);
    if (!current(s, r) || !Number.isSafeInteger(receipt.expiresAt) || !(expiry > now())) throw new DshPublicError(0, "OWNER_RESPONSE_STALE");
    clearTimeout(s.expiryTimer);
    s.validUntil = expiry;
    function elapsed() {
      if (session !== s || s.validUntil !== expiry) return;
      const remaining = expiry - now();
      if (remaining > 0) {
        s.expiryTimer = setTimeout(elapsed, Math.min(2_147_483_647, Math.ceil(remaining)));
        return;
      }
      if (binding) binding.endState = view.endState;
      const stillAdmitted = sameMerchantStoreVisit(s.scope, scope());
      retire({ ...initialView, foreground: stillAdmitted, endState: view.endState, directoryError: stillAdmitted ? readUnavailable : "" });
    }
    s.expiryTimer = setTimeout(elapsed, Math.min(2_147_483_647, Math.max(0, Math.ceil(expiry - now()))));
    if (!current(s, r)) throw new DshPublicError(0, "OWNER_RESPONSE_STALE");
    return receipt.value;
  }
  function publish(s: Session, changes: Partial<DirectoryView>) {
    if (!current(s)) return false;
    notify({ ...view, ...changes });
    return true;
  }
  function admitted(expected: DirectoryView) {
    return session && current(session) && expected === view && view.ready && !session.request ? session : null;
  }
  // A request owns its slot before any notification or abort callback can
  // reenter. A newer read may replace an older read, never a dispatched write.
  function begin(s: Session, kind: Request["kind"], retainDetail = false, replaceRead = false) {
    if (!current(s)) return null;
    const previous = s.request;
    if (previous && (!replaceRead || previous.kind !== "read" || kind !== "read")) return null;
    const r: Request = { controller: new AbortController(), kind };
    s.request = r;
    try {
      publish(s, { busy: true, ...(retainDetail ? {} : hiddenDetail) });
    } finally {
      previous?.controller.abort();
    }
    return current(s, r) ? r : null;
  }
  function clearRead(s: Session, r: Request) {
    if (!current(s, r)) return;
    s.request = null;
    publish(s, { busy: false });
  }
  function hideOnReadFailure(s: Session) {
    publish(s, { ...hiddenDirectory, draft: emptyDraft, locked: false, recovery: null, directoryError: readUnavailable });
  }
  async function load(s: Session, endState: EmployeeEndState | undefined, cursor?: string, replaceRead = false) {
    const r = begin(s, "read", false, replaceRead);
    if (!r) return;
    try {
      publish(s, { ...(cursor ? {} : hiddenDirectory), endState, directoryError: "" });
      if (!current(s, r)) return;
      const receipt = await readEmployees(actorId, storeId, r.controller.signal, cursor, endState, s.scope.session);
      if (!current(s, r)) return;
      const page = acceptRead(s, r, receipt, !cursor);
      if (current(s, r)) publish(s, { items: cursor ? [...view.items, ...page.items] : page.items, cursor: page.nextCursor, ready: true });
    } catch {
      if (current(s, r)) hideOnReadFailure(s);
    } finally {
      clearRead(s, r);
    }
  }
  async function refresh() {
    const s = session;
    if (!s || !current(s)) { await binding?.reconcile(); return; }
    if (s.request?.kind === "write") {
      s.refresh = true;
      publish(s, hiddenDirectory);
      return;
    }
    await load(s, view.endState, undefined, true);
  }
  async function restore(s: Session) {
    if (!current(s)) return;
    try {
      const recovery = await openEmployeeRegistrationRecovery(recoveryPort, "merchant", actorId, s.controller.signal);
      // A directory denial that occurred during restore may not be undone by it.
      if (!view.directoryError) publish(s, { recovery });
    } catch {
      publish(s, { recovery: null, message: recoveryUnavailable });
    }
  }
  // One admission source controls the private directory and all requests.
  // A retired presentation may not publish; a confirmed durable registration
  // still settles its original generation at the DSH SDK owner.
  function retire(next: DirectoryView) {
    const previous = session;
    session = null;
    clearTimeout(previous?.expiryTimer);
    try { notify(next); }
    finally {
      previous?.controller.abort();
      previous?.request?.controller.abort();
    }
  }
  function bindWorkspace(source: MerchantWorkspaceAccess) {
    if (binding) throw new Error("Employee directory already mounted");
    const owned: Binding = { source, endState: undefined, reconcile };
    binding = owned;
    let unsubscribe: (() => void) | undefined;
    function reconcile() {
      if (binding !== owned) return;
      if (session && !current(session)) {
        owned.endState = view.endState;
        retire({ ...initialView, endState: owned.endState });
      }
      if (binding !== owned || session) return;
      const admitted = scope();
      if (!admitted) {
        if (view.foreground) notify(initialView);
        return;
      }
      const s: Session = { scope: admitted, controller: new AbortController(), request: null, refresh: false, validUntil: Infinity };
      session = s;
      notify({ ...initialView, foreground: true, endState: owned.endState });
      if (current(s)) return Promise.all([load(s, owned.endState), restore(s)]).then(() => undefined, () => {
        // Retire only the failed visit and its requests; a newer admission
        // may already own the directory after a reentrant notification.
        if (binding !== owned || session !== s) return;
        retire({ ...initialView, foreground: true, endState: owned.endState, directoryError: readUnavailable });
      });
    }
    function reconcileFromSource() {
      // Source notifications cannot await. The admission owns its rejection.
      void reconcile();
    }
    function stop() {
      if (binding !== owned) return;
      binding = null;
      try { retire(initialView); }
      finally { unsubscribe?.(); }
    }
    try {
      unsubscribe = source.subscribe(reconcileFromSource);
      reconcileFromSource();
      return stop;
    } catch (error) {
      stop();
      throw error;
    }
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
  function historyMatchesEmployee(history: EmployeeProfileHistory, employee: EmployeeRecord) {
    const latest = history.items[0];
    return employee.version === 1 ? !latest && history.nextBeforeVersion === null :
      latest?.version === employee.version && latest.after.displayName === employee.displayName &&
      latest.after.department === employee.department && latest.after.jobTitle === employee.jobTitle;
  }
  async function openDetail(expected: DirectoryView, id: string) {
    const s = admitted(expected);
    if (!s || !view.items.some(item => item.id === id)) return;
    const r = begin(s, "read");
    if (!r) return;
    try {
      if (!current(s, r)) return;
      const detailReceipt = await readEmployeeDetail(actorId, storeId, id, r.controller.signal, s.scope.session);
      if (!current(s, r)) return;
      const detail = acceptRead(s, r, detailReceipt);
      if (!current(s, r)) return;
      const historyReceipt = await readEmployeeHistory(actorId, storeId, id, r.controller.signal, undefined, s.scope.session);
      if (!current(s, r)) return;
      const history = acceptRead(s, r, historyReceipt);
      if (current(s, r)) {
        if (!historyMatchesEmployee(history, detail.employee)) {
          hideOnReadFailure(s);
          return;
        }
        const { displayName, department, jobTitle, version } = detail.employee;
        publish(s, { detail, profileDraft: { expectedVersion: version, profile: { displayName, department, jobTitle }, reason: "" },
          profileOutcome: null, profileHistory: history, message: "" });
      }
    } catch {
      if (current(s, r)) hideOnReadFailure(s);
    } finally {
      clearRead(s, r);
    }
  }
  function closeDetail(expected: DirectoryView) {
    const s = admitted(expected);
    if (s) publish(s, { ...hiddenDetail, profileOutcome: null });
  }
  function editProfile(expected: DirectoryView, name: keyof EmployeeProfileFields | "reason", value: string) {
    const s = admitted(expected);
    if (!s || !expected.detail || !expected.profileDraft ||
        (expected.profileOutcome !== null && expected.profileOutcome !== "invalid")) return;
    const draft = expected.profileDraft;
    publish(s, { profileDraft: name === "reason" ? { ...draft, reason: value }
      : { ...draft, profile: { ...draft.profile, [name]: value } }, profileOutcome: null, message: "" });
  }
  function correction(expected: DirectoryView): EmployeeProfileChange | null {
    if (!expected.detail || !expected.profileDraft ||
        (expected.profileOutcome !== null && expected.profileOutcome !== "invalid" && expected.profileOutcome !== "unknown")) return null;
    try {
      const change = normalizeEmployeeProfileChange(expected.profileDraft);
      const employee = expected.detail.employee;
      if (change.expectedVersion !== employee.version ||
          (change.profile.displayName === employee.displayName && change.profile.department === employee.department && change.profile.jobTitle === employee.jobTitle)) return null;
      return change;
    } catch { return null; }
  }
  function canCorrectProfile(expected: DirectoryView) {
    return !!admitted(expected) && correction(expected) !== null;
  }
  async function correctProfile(expected: DirectoryView) {
    const s = admitted(expected), change = correction(expected);
    if (!s || !change || !expected.detail) return;
    const id = expected.detail.employee.id;
    const r = begin(s, "write", true);
    if (!r) return;
    publish(s, { profileDraft: change, message: "" });
    let result: ProfileOutcome = "confirmed";
    try {
      if (!current(s, r)) return;
      await correctEmployeeProfile(actorId, storeId, id, change, r.controller.signal, s.scope.session);
    } catch (error) {
      result = "unknown";
      if (error instanceof DshPublicError || error instanceof IdentityClientError) {
        if ([401, 403, 404].includes(error.status)) result = "denied";
        else if (error.status === 409 && error.code === "EMPLOYEE_PROFILE_CONFLICT") result = "conflict";
        else if (error.status === 400 && error.code === "EMPLOYEE_PROFILE_INVALID" && expected.profileOutcome !== "unknown") result = "invalid";
      }
    }
    if (!current(s, r)) return;
    s.request = null;
    const refreshRequested = s.refresh;
    s.refresh = false;
    const reload = result === "confirmed" || result === "conflict" || (refreshRequested && result !== "denied");
    publish(s, {
      ...(result === "denied" || reload ? hiddenDirectory : {}),
      busy: false, profileOutcome: result,
      message: result === "confirmed" ? "أكد DSH تصحيح الملف الوظيفي. اقرأ التفاصيل والسجل للإصدار الحالي."
        : result === "denied" ? "تعذر تأكيد التصحيح؛ انتهت الصلاحية أو لم يعد السجل متاحًا."
        : result === "conflict" ? "تعارض إصدار الموظف. اقرأ سجل التغييرات قبل تصحيح جديد."
        : result === "invalid" ? "راجع بيانات التصحيح والسبب."
        : "لم تتأكد النتيجة. أعد التصحيح بالقيم نفسها أو اقرأ سجل التغييرات لدى DSH.",
    });
    if (reload) await load(s, view.endState);
  }
  async function loadProfileHistory(expected: DirectoryView, beforeVersion?: number) {
    const s = admitted(expected);
    if (!s || !expected.detail || (beforeVersion !== undefined && beforeVersion !== expected.profileHistory?.nextBeforeVersion)) return;
    const id = expected.detail.employee.id;
    const r = begin(s, "read", true);
    if (!r) return;
    try {
      if (!current(s, r)) return;
      const historyReceipt = await readEmployeeHistory(actorId, storeId, id, r.controller.signal, beforeVersion, s.scope.session);
      if (!current(s, r)) return;
      const history = acceptRead(s, r, historyReceipt);
      if (!current(s, r)) return;
      const change = expected.profileOutcome === "unknown" ? expected.profileDraft : null;
      const matchingVersion = change && history.items.find(event => event.version === change.expectedVersion + 1);
      if (change && matchingVersion) {
        let outcome: ProfileOutcome = "confirmed";
        try { parseEmployeeProfileChangeReceipt(matchingVersion, id, actorId, change); }
        catch { outcome = "conflict"; }
        s.request = null;
        publish(s, { ...hiddenDirectory, busy: false, profileOutcome: outcome,
          message: outcome === "confirmed" ? "أكد سجل DSH التصحيح السابق."
            : "هذا الإصدار يحمل تصحيحًا مختلفًا. اقرأ الملف الحالي قبل تصحيح جديد." });
        await load(s, view.endState);
        return;
      }
      if (beforeVersion === undefined && !change && !historyMatchesEmployee(history, expected.detail.employee)) {
        hideOnReadFailure(s);
        return;
      }
      publish(s, { profileHistory: history });
    } catch {
      if (current(s, r)) hideOnReadFailure(s);
    } finally {
      clearRead(s, r);
    }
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
    if (!r) return;
    publish(s, { message: "", outcome: null });
    let reload = false;
    try {
      if (!current(s, r)) return;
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
      try { await saveEmployee(actorId, storeId, claimed.input, r.controller.signal, s.scope.session); }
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
    getSnapshot: () => session && !current(session) ? initialView : view, getServerSnapshot: () => initialView,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    bindWorkspace, refresh, selectFilter, loadMore, openDetail, closeDetail, edit, canSave, save,
    editProfile, canCorrectProfile, correctProfile, loadProfileHistory,
  };
}
