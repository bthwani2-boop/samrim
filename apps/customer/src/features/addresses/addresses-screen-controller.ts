import { type CustomerAddress, type CustomerAddressChange, type CustomerAddressPage, DshPublicError, isCustomerAddressId, normalizeCustomerAddressChange } from "@bthwani/dsh";
import { identitySessionExpiryMilliseconds } from "@bthwani/identity";
import type { PrivatePresentationScope } from "../access/private-presentation-scope.ts";
import { type AddressLocationVisit, type Coordinate, copyCoordinate, parseDraftCoordinates } from "./address-location-selection.ts";
import { settledAddressRejection } from "./address-operations.ts";
import type { AddressRecovery } from "./address-recovery.ts";

export type AddressDraft = { id: string; expectedVersion: number; cityId: string; label: string; details: string; latitude: string; longitude: string };
type Pending = Readonly<Pick<AddressDraft, "id" | "expectedVersion">>;
type OwnerScope = Readonly<{ actor: string; familyId: string | undefined }>;
type ReadState = OwnerScope & { items: readonly CustomerAddress[]; next: string | undefined };
type Retained = OwnerScope & { draft: AddressDraft };
type Notice = OwnerScope & { message: string };
export type AddressScreenMemory = { retained: Retained | null; notice: Notice | null };
type ReadyAddressScreen = Readonly<{
  phase: "ready";
  view: ReadState;
  draft: AddressDraft | null;
  pending: Pending | null;
  recoveryBlocked: boolean;
  message: string;
  busy: boolean;
  map: AddressLocationVisit | null;
}>;
type UnreadyPhase = "concealed" | "loading" | "session-required" | "denied" | "unavailable";
type UnreadyAddressScreen = Readonly<{
  phase: UnreadyPhase;
  view: null;
  draft: null;
  pending: null;
  recoveryBlocked: false;
  message: string;
  busy: false;
  map: null;
}>;
export type AddressScreenView = ReadyAddressScreen | UnreadyAddressScreen;
function unready(phase: UnreadyPhase, message = ""): UnreadyAddressScreen {
  return { phase, view: null, draft: null, pending: null, recoveryBlocked: false, message, busy: false, map: null };
}
export const emptyAddressScreen: AddressScreenView = Object.freeze(unready("concealed"));
type PageReceipt = { page: CustomerAddressPage; expiresAt: number; familyId: string | undefined };
type Transport = Readonly<{
  list: (signal: AbortSignal, actor?: string, after?: string, familyId?: string) => Promise<PageReceipt>;
  read: (signal: AbortSignal, actor: string, id: string, familyId: string | undefined) => Promise<{ address: CustomerAddress; expiresAt: number }>;
  verify: (signal: AbortSignal, actor: string, familyId: string | undefined) => Promise<{ actorId: string; sessionExpiresAt: string; familyId?: string | undefined }>;
  recover: (actor: string, command: { id: string; change: CustomerAddressChange } | undefined, signal: AbortSignal, familyId: string | undefined) => Promise<AddressRecovery>;
  randomUUID: () => string;
}>;
const toAddressDraft = (a: CustomerAddress): AddressDraft => ({
  id: a.id, expectedVersion: a.version, cityId: a.cityId, label: a.label, details: a.details,
  latitude: String(a.latitude), longitude: String(a.longitude),
});
export function toAddressChange(d: AddressDraft): CustomerAddressChange | undefined {
  const pin = parseDraftCoordinates(d.latitude, d.longitude);
  if (!pin) return undefined;
  return normalizeCustomerAddressChange({ cityId: d.cityId, label: d.label, details: d.details, ...pin, expectedVersion: d.expectedVersion });
}
function fresh(id: string, expectedVersion = 0): AddressDraft {
  return { id, expectedVersion, cityId: "", label: "", details: "", latitude: "", longitude: "" };
}
function sameOwner(a: OwnerScope | null, b: OwnerScope) {
  return a?.actor === b.actor && a.familyId === b.familyId;
}
const unavailable = () => new DshPublicError(503, "OWNER_UNAVAILABLE");

// One foreground entry owns the feature's editable projection and requests.
// The shared presentation scope alone admits time/visibility; recovery alone
// resolves durable command generations. Memory contains no owner authority.
export function openAddressScreen(
  scope: PrivatePresentationScope, routeId: string | undefined, memory: AddressScreenMemory,
  transport: Transport, publish: (view: AddressScreenView) => void, reload: () => void,
) {
  const entry = new AbortController();
  let state: AddressScreenView = unready("loading");
  let active: AbortController | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  let checking = false;
  let locationGeneration = 0;
  function current() { return !entry.signal.aborted && scope.isCurrent(); }
  function update(next: Partial<Omit<ReadyAddressScreen, "phase">>) {
    if (state.phase !== "ready") return;
    state = { ...state, ...next };
    publish(state);
  }
  function stop(phase: Exclude<UnreadyPhase, "loading"> = "concealed", message = "") {
    if (entry.signal.aborted) return;
    entry.abort();
    active?.abort();
    active = null;
    clearInterval(timer);
    state = unready(phase, message);
    publish(state);
  }
  function check() {
    if (!current()) throw unavailable();
  }
  function admit(expiresAt: number | null) {
    check();
    if (expiresAt === null || !scope.admitExpiry(expiresAt)) throw unavailable();
    check();
  }
  function fail(error: unknown, message: string) {
    if (!current()) return;
    if (error instanceof DshPublicError && [401, 403].includes(error.status)) {
      memory.retained = null;
      memory.notice = null;
      if (error.status === 401) stop("session-required", "يلزم التحقق من الجلسة قبل عرض عناوينك.");
      else stop("denied", "لا تتوفر صلاحية عرض العناوين لهذه الجلسة.");
      return;
    }
    stop("unavailable", message);
  }
  function admitPage(receipt: PageReceipt, owner?: OwnerScope) {
    admit(receipt.expiresAt);
    if (owner && !sameOwner({ actor: receipt.page.actorId, familyId: receipt.familyId }, owner)) throw unavailable();
  }
  async function verify(owner: OwnerScope) {
    const session = await transport.verify(entry.signal, owner.actor, owner.familyId);
    check();
    if (!sameOwner({ actor: session.actorId, familyId: session.familyId }, owner)) throw new DshPublicError(401, "UNAUTHORIZED");
    admit(identitySessionExpiryMilliseconds(session.sessionExpiresAt));
  }
  async function load() {
    if (!current()) return;
    try {
      let result = await transport.list(entry.signal);
      admitPage(result);
      const owner = { actor: result.page.actorId, familyId: result.familyId };
      const previousNotice = sameOwner(memory.notice, owner) ? memory.notice?.message ?? "" : "";
      memory.notice = null;
      if (!sameOwner(memory.retained, owner)) memory.retained = null;
      let draft: AddressDraft | null = null;
      let pending: Pending | null = null;
      let recoveryBlocked = false;
      let message = previousNotice;
      async function find(id: string) {
        check();
        const known = result.page.items.find(address => address.id === id);
        if (known) return known;
        try {
          const lookup = await transport.read(entry.signal, owner.actor, id, owner.familyId);
          admit(lookup.expiresAt);
          if (lookup.address.id !== id) throw unavailable();
          return lookup.address;
        } catch (error) {
          const refusal = settledAddressRejection(error, "read");
          if (refusal?.error.code !== "ADDRESS_NOT_FOUND") throw error;
          admit(refusal.expiresAt);
          return undefined;
        }
      }
      const recovery = await transport.recover(owner.actor, undefined, entry.signal, owner.familyId);
      check();
      if ("expiresAt" in recovery) admit(recovery.expiresAt);
      if (recovery.kind === "confirmed" || recovery.kind === "conflict") {
        memory.retained = null;
        message = recovery.kind === "confirmed" ? "تم التحقق من حفظ العنوان لدى DSH." : "تغيّر العنوان لدى DSH؛ لم يثبت حفظ العملية السابقة.";
        result = await transport.list(entry.signal, owner.actor, undefined, owner.familyId);
        admitPage(result, owner);
      }
      if (recovery.kind === "retry") {
        pending = recovery.scope;
        const saved = memory.retained;
        const found = await find(pending.id);
        check();
        draft = saved?.draft.id === pending.id && saved.draft.expectedVersion === pending.expectedVersion
          ? saved.draft : found?.version === pending.expectedVersion ? toAddressDraft(found) : fresh(pending.id, pending.expectedVersion);
        memory.retained = { ...owner, draft };
        message = [previousNotice, "نتيجة حفظ سابق غير مؤكدة. أعد إدخال البيانات نفسها ثم أعد الحفظ، أو حدّث العناوين للتحقق من DSH."].filter(Boolean).join(" ");
      } else if (recovery.kind === "no-attempt" || recovery.kind === "confirmed" || recovery.kind === "conflict") {
        const selected = routeId && isCustomerAddressId(routeId) ? await find(routeId) : undefined;
        const saved = memory.retained;
        if (saved) {
          const found = saved.draft.id === routeId ? selected : await find(saved.draft.id);
          check();
          if (found ? found.version === saved.draft.expectedVersion : saved.draft.expectedVersion === 0) {
            draft = saved.draft;
          } else {
            memory.retained = null;
            message = "تغيّر العنوان لدى DSH؛ أعد إدخال التعديلات على النسخة الحالية.";
          }
        }
        if (!memory.retained && selected) draft = toAddressDraft(selected);
        if (routeId !== undefined && !selected && recovery.kind === "no-attempt") message = "هذا العنوان غير متاح في حسابك.";
      } else {
        await verify(owner);
        recoveryBlocked = true;
        message = "تعذّر التحقق من استرداد الحفظ السابق. لا يمكن إرسال عملية جديدة قبل التحقق.";
      }
      check();
      state = { phase: "ready", view: { ...owner, items: result.page.items, next: result.page.nextCursor },
        draft, pending, recoveryBlocked, message, busy: false, map: null };
      publish(state);
      timer = setInterval(() => {
        if (!current() || active || checking) return;
        checking = true;
        void verify(owner).catch(error => fail(error, "تعذّر التحقق من الجلسة. أعد المحاولة بعد التحقق من الاتصال.")).finally(() => { checking = false; });
      }, 15000);
    } catch (error) {
      fail(error, "تعذّر التحقق من عناوين حسابك. أعد المحاولة بعد التحقق من الاتصال.");
    }
  }
  function canEdit() {
    return current() && state.view !== null && !active && !state.recoveryBlocked;
  }
  function createLocationVisit(): AddressLocationVisit {
    const visit: AddressLocationVisit = Object.freeze({
      key: ++locationGeneration,
      isCurrent: () => canEdit() && state.map === visit && state.draft !== null,
      select(pin: Coordinate) {
        if (!visit.isCurrent()) return;
        const coordinate = copyCoordinate(pin);
        if (!coordinate || !visit.isCurrent()) return;
        updateDraft(old => old ? { ...old, latitude: String(coordinate.latitude), longitude: String(coordinate.longitude) } : null, true);
      },
    });
    return visit;
  }
  function updateDraft(change: (old: AddressDraft | null) => AddressDraft | null, closeLocation = false) {
    const view = state.view;
    const previous = state.draft;
    if (!view || !canEdit()) return;
    const next = change(previous);
    if (!canEdit() || state.draft !== previous) return;
    if (state.pending && (!next || next.id !== state.pending.id || next.expectedVersion !== state.pending.expectedVersion)) return;
    const map = closeLocation || !next ? null : state.map && (
      !previous || previous.id !== next.id || previous.expectedVersion !== next.expectedVersion ||
      previous.latitude !== next.latitude || previous.longitude !== next.longitude
    ) ? createLocationVisit() : state.map;
    memory.retained = next ? { actor: view.actor, familyId: view.familyId, draft: next } : null;
    // Replace the entire editor generation with the draft in one publication.
    update({ draft: next, map });
  }
  function choose(address: CustomerAddress) {
    if (!canEdit() || state.pending || !state.view?.items.includes(address)) return;
    updateDraft(() => toAddressDraft(address), true);
  }
  function add() {
    if (!canEdit() || state.pending) return;
    updateDraft(() => fresh("addr-" + transport.randomUUID().replaceAll("-", "")), true);
  }
  function toggleMap() {
    if (canEdit() && state.draft) update({ map: state.map ? null : createLocationVisit() });
  }
  function owns(c: AbortController) { return current() && active === c && !c.signal.aborted; }
  function begin() {
    const c = new AbortController();
    active = c;
    update({ busy: true, map: null });
    return c;
  }
  function finish(c: AbortController) {
    if (owns(c)) {
      active = null;
      update({ busy: false });
    }
  }
  async function more() {
    const view = state.view;
    if (!current() || active || !view?.next) return;
    const c = begin();
    try {
      if (!owns(c)) return;
      const result = await transport.list(c.signal, view.actor, view.next, view.familyId);
      if (!owns(c)) return;
      admitPage(result, view);
      update({ view: { ...view, items: [...view.items, ...result.page.items], next: result.page.nextCursor } });
    } catch (error) {
      if (owns(c)) fail(error, "تعذّرت قراءة العناوين؛ أعد التحقق.");
    } finally { finish(c); }
  }
  function refresh() {
    if (!current()) return;
    stop();
    reload();
  }
  async function save() {
    const { view, draft, pending } = state;
    if (!view || !draft || !canEdit()) return;
    const change = toAddressChange(draft);
    if (!change || (pending && (pending.id !== draft.id || pending.expectedVersion !== draft.expectedVersion))) {
      update({ message: "تحقق من المدينة واسم العنوان وتفاصيله والإحداثيات." });
      return;
    }
    const owner = { actor: view.actor, familyId: view.familyId };
    memory.retained = { ...owner, draft };
    const c = begin();
    update({ message: "" });
    try {
      if (!owns(c)) return;
      const result = await transport.recover(owner.actor, { id: draft.id, change }, c.signal, owner.familyId);
      if (!owns(c)) return;
      if ("expiresAt" in result) admit(result.expiresAt);
      if (result.kind === "confirmed" || result.kind === "conflict") {
        memory.retained = null;
        memory.notice = { ...owner, message: result.kind === "confirmed" ? "تم التحقق من حفظ العنوان لدى DSH." : "تغيّر العنوان لدى DSH؛ لم يثبت حفظ العملية السابقة." };
        refresh();
      } else if (result.kind === "rejected") {
        update({ pending: null });
        if (result.status === 409) {
          memory.retained = null;
          memory.notice = { ...owner, message: "تغيّر العنوان لدى DSH. أعد قراءة العناوين قبل تعديل جديد." };
          refresh();
        } else update({ message: "رفض DSH البيانات أو المدينة المختارة." });
      } else {
        memory.notice = { ...owner, message: result.kind === "mismatch" ? "البيانات تختلف عن عملية الحفظ الأصلية." : "لم تتأكد نتيجة الحفظ؛ جارٍ التحقق من العملية الأصلية." };
        refresh();
      }
    } catch (error) {
      if (owns(c)) fail(error, "لم تتأكد نتيجة الحفظ. أعد التحقق من الحساب ثم اقرأ العناوين.");
    } finally { finish(c); }
  }
  if (current()) {
    publish(state);
    void load();
  } else entry.abort();
  return { updateDraft, choose, add, toggleMap, more, save, dispose: () => stop() };
}
