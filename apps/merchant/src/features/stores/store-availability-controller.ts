import { DshPublicError, type StoreOperationalAvailability, type StoreOperationalChange, type StoreWeeklyWindow, validStoreOperationalChange } from "@bthwani/dsh";
import { type MerchantSession, type MerchantWorkspaceAccess, merchantWorkspaceAdmitted } from "../access/entry-access";
import type { MerchantCommandRecoveryPort } from "../mutation-recovery/command-journal";
import type { readMerchantAvailability, saveMerchantAvailability } from "./store-availability-transport";
import { type AvailabilityRecovery, executeAvailabilityChange, openAvailabilityRecovery } from "./store-command-recovery";

export const clock = (minutes: number) =>
  `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
const latinDigits = (value: string) => value.replace(/[٠-٩۰-۹]/g, digit => String(digit.charCodeAt(0) & 15));
export type ScheduleDraft = Readonly<{
  periods: readonly Readonly<{ id: string; weekday: number; opens: string; closes: string }>[];
  preparation: string;
  closedWeek: boolean;
}>;
type View = Readonly<{
  visit: object; foreground: boolean; snapshot: StoreOperationalAvailability | null;
  recovery: AvailabilityRecovery | null; loading: boolean; saving: boolean;
  minutes: string; reason: string; schedule: ScheduleDraft | null;
  error: "DENIED" | "UNAVAILABLE" | null; notice: string;
}>;
const initial: View = Object.freeze({ visit: {}, foreground: false, snapshot: null, recovery: null,
  loading: false, saving: false, minutes: "", reason: "", schedule: null, error: null, notice: "" });
const pendingOf = (view: View) => view.recovery?.record && !view.recovery.record.attempt.settled ? view.recovery.record : null;
const isPaused = (snapshot: StoreOperationalAvailability) => Boolean(snapshot.pausedUntil && Date.parse(snapshot.pausedUntil) > Date.now());
function parseClock(value: string, allowsMidnight: boolean): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(latinDigits(value).trim());
  if (!match) return null;
  const hours = Number(match[1]), minutes = Number(match[2]);
  if (hours === 24 && minutes === 0 && allowsMidnight) return 1440;
  return hours < 24 && minutes < 60 ? hours * 60 + minutes : null;
}
function scheduleFields(draft: ScheduleDraft): Pick<StoreOperationalChange, "weekly" | "preparationMinutes"> | null {
  const preparation = latinDigits(draft.preparation).trim();
  if (!/^\d{1,4}$/.test(preparation) || Number(preparation) > 1440 ||
    (draft.periods.length === 0 && !draft.closedWeek)) return null;
  const weekly: StoreWeeklyWindow[] = [];
  for (const period of draft.periods) {
    const opens = parseClock(period.opens, false), closes = parseClock(period.closes, true);
    if (opens === null || closes === null || opens === closes) return null;
    weekly.push({ weekday: period.weekday, opens, closes });
  }
  return { preparationMinutes: Number(preparation), weekly };
}

export function createStoreAvailabilityController({ actorId, storeId, port, read, save }: {
  actorId: string; storeId: string; port: MerchantCommandRecoveryPort;
  read: typeof readMerchantAvailability; save: typeof saveMerchantAvailability;
}) {
  let view = initial;
  let binding: { source: MerchantWorkspaceAccess } | null = null;
  let active: AbortController | null = null;
  let session: MerchantSession | null = null;
  const listeners = new Set<() => void>();
  function publish(next: View) {
    const schedule = next.schedule && next.schedule !== view.schedule
      ? Object.freeze({ ...next.schedule, periods: Object.freeze(next.schedule.periods.map(period => Object.freeze({ ...period }))) })
      : next.schedule;
    view = next === initial ? initial : Object.freeze({ ...next, schedule });
    for (const listener of listeners) listener();
  }
  function admittedSession() {
    if (!binding) return null;
    const parent = binding.source.getSnapshot();
    return merchantWorkspaceAdmitted(parent) && parent.session?.actorId === actorId &&
      parent.standing?.value.stores.some(store => store.id === storeId) ? parent.session : null;
  }
  function current(request: AbortController) {
    const admitted = admittedSession();
    return active === request && !request.signal.aborted && admitted !== null && admitted.familyId === session?.familyId;
  }
  function retire() {
    const request = active;
    active = null;
    session = null;
    try { if (view !== initial) publish(initial); } finally { request?.abort(); }
  }
  function fromSnapshot(snapshot: StoreOperationalAvailability): ScheduleDraft {
    return { periods: (snapshot.weekly ?? []).map(period => ({ id: port.randomUUID(),
      weekday: period.weekday, opens: clock(period.opens), closes: clock(period.closes) })),
      preparation: snapshot.weekly === null ? "" : String(snapshot.preparationMinutes),
      closedWeek: snapshot.weekly?.length === 0 };
  }
  async function load(notice = "") {
    const admitted = admittedSession();
    if (!admitted) return;
    const old = active;
    const request = new AbortController();
    active = request;
    session = admitted;
    old?.abort();
    if (!current(request)) return;
    publish({ ...initial, visit: {}, foreground: true, loading: true, notice });
    if (!current(request)) return;
    try {
      // Observe the recovery generation after any prior locked dispatch.
      // Read the current owner only after that generation has settled or failed.
      const recovery = await openAvailabilityRecovery(port, actorId, storeId);
      if (!current(request)) return;
      const snapshot = await read(storeId, request.signal, actorId, admitted);
      if (!current(request)) return;
      if (snapshot.storeId !== storeId) throw Error("OWNER_RESPONSE_INVALID");
      const pending = recovery.record && !recovery.record.attempt.settled;
      const verified = Object.freeze({ ...snapshot, weekly: snapshot.weekly === null ? null :
        Object.freeze(snapshot.weekly.map(period => Object.freeze({ ...period }))) as StoreWeeklyWindow[] });
      publish({ ...view, snapshot: verified, recovery, loading: false, schedule: pending ? fromSnapshot(verified) : null });
    } catch (error) {
      if (current(request)) publish({ ...view, loading: false, error: error instanceof DshPublicError &&
        (error.status === 401 || error.status === 403) ? "DENIED" : "UNAVAILABLE" });
    }
  }
  function bindWorkspace(source: MerchantWorkspaceAccess) {
    if (binding) throw Error("Availability already mounted");
    const owned = { source };
    binding = owned;
    let unsubscribe: (() => void) | undefined;
    function reconcile() {
      if (binding !== owned) return;
      const admitted = admittedSession();
      if (!admitted || (active && admitted.familyId !== session?.familyId)) retire();
      if (admitted && !active) void load();
    }
    function stop() {
      if (binding !== owned) return;
      binding = null;
      try { unsubscribe?.(); } finally { retire(); }
    }
    try { unsubscribe = source.subscribe(reconcile); reconcile(); return stop; }
    catch (error) { stop(); throw error; }
  }
  function editable(expected: View) {
    return !!active && current(active) && expected.visit === view.visit && !!view.snapshot &&
      !!view.recovery && !view.loading && !view.saving;
  }
  function edit(expected: View, change: (current: View) => Partial<Pick<View, "minutes" | "reason" | "schedule">>) {
    if (!editable(expected)) return;
    const before = view;
    const next = change(before);
    if (view !== before || !editable(expected)) return;
    publish({ ...before, ...next, notice: "" });
  }
  function beginSchedule(expected: View) {
    const snapshot = view.snapshot;
    if (!snapshot || pendingOf(view)) return;
    edit(expected, () => ({ schedule: fromSnapshot(snapshot), reason: "", minutes: "" }));
  }
  function cancelSchedule(expected: View) {
    if (!pendingOf(view)) edit(expected, () => ({ schedule: null, reason: "", minutes: "" }));
  }
  function proposal(expected: View, shownPaused: boolean) {
    const snapshot = expected.snapshot, recovery = expected.recovery;
    if (expected !== view || !editable(expected) || !snapshot || !recovery) return null;
    const pending = pendingOf(expected), paused = isPaused(snapshot);
    if (!pending && paused !== shownPaused) return null;
    const fields = expected.schedule ? scheduleFields(expected.schedule) : snapshot.weekly === null ? null : {
      weekly: snapshot.weekly, preparationMinutes: snapshot.preparationMinutes,
    };
    if (!fields) return null;
    const minutes = latinDigits(expected.minutes);
    if (!pending && !expected.schedule && !paused && (!/^\d{1,6}$/.test(minutes) || Number(minutes) <= 0)) return null;
    const pausedUntil = pending ? pending.pausedUntil : expected.schedule
      ? (paused ? snapshot.pausedUntil ?? null : null)
      : paused ? null : new Date(Date.now() + Number(minutes) * 60_000).toISOString();
    const draft = { expectedVersion: pending?.expectedVersion ?? snapshot.version, ...fields,
      pausedUntil, reason: expected.reason.trim() };
    return validStoreOperationalChange({ ...draft, operationId: "availability-draft" }) ? { draft, recovery } : null;
  }
  function canSave(expected: View, shownPaused: boolean) { return proposal(expected, shownPaused) !== null; }
  async function refresh(expected: View) {
    if (expected === view && active && current(active) && !view.loading && !view.saving) await load();
  }
  async function commit(expected: View, shownPaused: boolean) {
    const request = active, proposed = proposal(expected, shownPaused);
    if (!request || !proposed) return;
    publish({ ...view, saving: true, notice: "" });
    if (!current(request)) return;
    try {
      const outcome = await executeAvailabilityChange(port, proposed.recovery, proposed.draft, request.signal,
        command => {
          if (!current(request)) throw new DshPublicError(0, "OWNER_RESPONSE_STALE");
          return save(storeId, actorId, command, request.signal, session ?? undefined);
        });
      if (!current(request)) return;
      await load(outcome === "saved" ? "أكد DSH نتيجة العملية الأصلية. لا يُعرض السجل إلا بعد قراءة الإتاحة الحالية."
        : outcome === "version" ? "تغيّر إصدار الإتاحة. راجع الإتاحة الحالية قبل إجراء تغيير جديد."
          : "رفض DSH التغيير. راجع الفترات والمدة والسبب وسياسة المدينة.");
    } catch (error) {
      if (!current(request)) return;
      if (error instanceof Error && error.message === "AVAILABILITY_RECOVERY_MISMATCH") {
        publish({ ...view, saving: false, notice: "أدخل الجدول ومدة التجهيز والسبب الأصليين للعملية المعلقة." });
      } else {
        await load("لم تتأكد نتيجة الحفظ. تحقّق من العملية الأصلية قبل إنشاء تغيير آخر.");
      }
    }
  }
  return {
    getSnapshot: () => view, getServerSnapshot: () => initial,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    bindWorkspace, edit, beginSchedule, cancelSchedule, canSave, refresh, commit,
  };
}
