import { type MerchantStoreProfile, validMerchantStoreProfileChange } from "@bthwani/dsh";
import { type MerchantSession, type MerchantWorkspaceAccess, merchantWorkspaceAdmitted } from "../access/entry-access";
import type { MerchantCommandRecoveryPort } from "../mutation-recovery/command-journal";
import { claimProfileChange, openProfileRecovery, type ProfileRecovery, profileRejection, settleProfileChange } from "./store-command-recovery";
import type { readStoreProfile, saveStoreProfile } from "./store-profile-transport";

type ProfileView = Readonly<{
  visit: object;
  foreground: boolean;
  profile: MerchantStoreProfile | null;
  recovery: ProfileRecovery | null;
  name: string;
  description: string;
  loading: boolean;
  saving: boolean;
  message: string;
}>;
const initial: ProfileView = Object.freeze({
  visit: {}, foreground: false, profile: null, recovery: null,
  name: "", description: "", loading: false, saving: false, message: "",
});
const readFailure = "تعذّر التحقق من بيانات المتجر أو سجل استرداد الحفظ. أعد القراءة.";
const trimmed = (value: string) => value.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");

// Own presentation only. Identity and DSH admit the Store, and the existing
// recovery protocol alone owns the durable command identity and fingerprint.
export function createStoreProfileController({ actorId, storeId, recoveryPort, read, save }: {
  actorId: string;
  storeId: string;
  recoveryPort: MerchantCommandRecoveryPort;
  read: typeof readStoreProfile;
  save: typeof saveStoreProfile;
}) {
  let view = initial;
  let binding: { source: MerchantWorkspaceAccess } | null = null;
  let active: AbortController | null = null;
  let session: MerchantSession | null = null;
  const listeners = new Set<() => void>();

  function publish(next: ProfileView) {
    view = Object.freeze(next);
    for (const listener of listeners) listener();
  }
  function admittedSession() {
    if (!binding) return null;
    const parent = binding.source.getSnapshot();
    return merchantWorkspaceAdmitted(parent) && parent.session?.actorId === actorId &&
      parent.standing?.value.stores.some(store => store.id === storeId) ? parent.session : null;
  }
  function current(controller: AbortController) {
    const admitted = admittedSession();
    return active === controller && !controller.signal.aborted && admitted !== null && admitted.familyId === session?.familyId;
  }
  function retire() {
    const previous = active;
    active = null;
    session = null;
    previous?.abort();
    if (!active && view !== initial) publish(initial);
  }
  async function load() {
    const admitted = admittedSession();
    if (!admitted) return;
    const previous = active;
    const controller = new AbortController();
    active = controller;
    session = admitted;
    previous?.abort();
    if (!current(controller)) return;
    publish({ ...initial, visit: {}, foreground: true, loading: true });
    if (!current(controller)) return;
    try {
      const [profile, recovery] = await Promise.all([
        read(storeId, actorId, controller.signal, admitted),
        openProfileRecovery(recoveryPort, { actorId, storeId }),
      ]);
      if (!current(controller)) return;
      publish({ ...view, profile, recovery, name: profile.name, description: profile.description, loading: false });
    } catch {
      if (current(controller)) publish({ ...view, loading: false, message: readFailure });
    }
  }
  function bindWorkspace(source: MerchantWorkspaceAccess) {
    if (binding) throw new Error("Store profile already mounted");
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
    try {
      unsubscribe = source.subscribe(reconcile);
      reconcile();
      return stop;
    } catch (error) {
      stop();
      throw error;
    }
  }
  function editable(expected: ProfileView) {
    return !!active && current(active) && expected.visit === view.visit && !!view.profile &&
      !view.loading && !view.saving && !!view.recovery &&
      (!view.profile.published || Boolean(view.recovery.record && !view.recovery.record.attempt.settled));
  }
  function proposal(expected: ProfileView) {
    const profile = expected.profile, recovery = expected.recovery;
    if (expected !== view || !profile || !recovery || !editable(expected)) return null;
    const pending = recovery.record && !recovery.record.attempt.settled ? recovery.record : null;
    const change = {
      operationId: "profile-draft",
      expectedVersion: pending?.expectedVersion ?? profile.version,
      name: trimmed(expected.name), description: trimmed(expected.description),
    };
    if (!pending && change.name === profile.name && change.description === profile.description) return null;
    return validMerchantStoreProfileChange(change) ? { change, recovery } : null;
  }
  function canSave(expected: ProfileView) {
    return proposal(expected) !== null;
  }
  function edit(expected: ProfileView, field: "name" | "description", value: string) {
    if (editable(expected)) publish({ ...view, [field]: value, message: "" });
  }
  async function refresh(expected: ProfileView) {
    if (expected === view && active && current(active) && !view.saving && !view.loading) await load();
  }
  async function commit(expected: ProfileView, onUpdated?: () => void) {
    const controller = active;
    const proposed = proposal(expected);
    const admitted = session;
    if (!controller || !proposed || !admitted) return;
    publish({ ...view, saving: true, message: "" });
    let outcome: "saved" | "published" | "version" | null = null;
    let claimed = false;
    try {
      if (!current(controller)) return;
      const result = await claimProfileChange(recoveryPort, proposed.recovery, proposed.change, controller.signal);
      claimed = true;
      if (!current(controller)) return;
      try {
        await save(storeId, actorId, result.command, controller.signal, admitted);
        outcome = "saved";
      } catch (error) {
        outcome = profileRejection(error);
        if (!outcome) throw error;
      }
      // An exact owner receipt or stale-version decision settles the existing
      // generation even if its presentation was retired during dispatch.
      if (outcome !== "published") await settleProfileChange(recoveryPort, result.recovery);
      if (!current(controller)) return;
      const message = outcome === "saved"
        ? "تم تأكيد العملية الأصلية لدى DSH وقراءة أحدث بيانات المتجر."
        : outcome === "published"
          ? "رفض DSH التعديل أثناء النشر. العملية الأصلية ما زالت معلقة؛ لا يُسمح بإنشاء عملية بديلة."
          : "رفض DSH الإصدار القديم. راجع أحدث البيانات قبل الحفظ مجددًا.";
      const [profile, recovery] = await Promise.all([
        read(storeId, actorId, controller.signal, admitted),
        openProfileRecovery(recoveryPort, { actorId, storeId }),
      ]);
      if (!current(controller)) return;
      publish({ ...view, visit: {}, profile, recovery, name: profile.name, description: profile.description, saving: false, message });
      if (current(controller)) onUpdated?.();
    } catch (error) {
      if (!current(controller)) return;
      if (!claimed && error instanceof Error && error.message === "PROFILE_RECOVERY_MISMATCH") {
        publish({ ...view, saving: false, message: "أدخل الاسم والوصف الأصليين للعملية المعلقة؛ لا يمكن استبدالها بعملية جديدة." });
      } else {
        publish({ ...initial, visit: {}, foreground: true, message: outcome === "saved" || outcome === "version"
          ? "حُسمت نتيجة العملية لدى DSH، لكن تعذّر إكمال الاسترداد أو قراءة أحدث البيانات. أعد القراءة."
          : "لم تتأكد نتيجة العملية. أعد القراءة للتحقق من سجل الاسترداد دون إنشاء عملية بديلة." });
      }
    }
  }

  return {
    getSnapshot: () => view, getServerSnapshot: () => initial,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    bindWorkspace, editable, canSave, edit, refresh, commit,
  };
}
