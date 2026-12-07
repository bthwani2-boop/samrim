import { type MerchantStoreProfile, validMerchantStoreProfileChange } from "@bthwani/dsh";
import { createMerchantStoreViewLifetime, type MerchantStoreViewLifetime } from "../access/store-view-lifetime";
import type { MerchantCommandRecoveryPort } from "../mutation-recovery/command-journal";
import { executeProfileChange, openProfileRecovery, type ProfileRecovery } from "./store-command-recovery";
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
  const lifetime = createMerchantStoreViewLifetime(actorId, storeId, { read: { load, conceal: () => { if (view !== initial) publish(initial); } } });
  const listeners = new Set<() => void>();

  function publish(next: ProfileView) {
    view = Object.freeze(next);
    for (const listener of listeners) listener();
  }
  const current = lifetime.currentRead;
  async function load(admitted: MerchantStoreViewLifetime, controller: AbortController) {
    publish({ ...initial, visit: {}, foreground: true, loading: true });
    if (!current(controller)) return;
    try {
      const recovery = await openProfileRecovery(recoveryPort, { actorId, storeId });
      if (!current(controller)) return;
      const profile = await read(storeId, actorId, controller.signal, admitted.session);
      if (!current(controller)) return;
      publish({ ...view, profile, recovery, name: profile.name, description: profile.description, loading: false });
    } catch {
      if (current(controller)) publish({ ...view, loading: false, message: readFailure });
    }
  }

  function editable(expected: ProfileView) {
    return lifetime.getRead() !== null && expected.visit === view.visit && !!view.profile &&
      !view.loading && !view.saving && !!view.recovery &&
      (!view.profile.published || Boolean(view.recovery.record && !view.recovery.record.attempt.settled));
  }
  function proposal(expected: ProfileView) {
    const profile = expected.profile, recovery = expected.recovery;
    if (expected !== view || !profile || !recovery || !editable(expected)) return null;
    const pending = recovery.record && !recovery.record.attempt.settled ? recovery.record : null;
    const change = {
      expectedVersion: pending?.expectedVersion ?? profile.version,
      name: trimmed(expected.name), description: trimmed(expected.description),
    };
    if (!pending && change.name === profile.name && change.description === profile.description) return null;
    return validMerchantStoreProfileChange({ operationId: "profile-draft", ...change }) ? { change, recovery } : null;
  }
  function canSave(expected: ProfileView) {
    return proposal(expected) !== null;
  }
  function edit(expected: ProfileView, field: "name" | "description", value: string) {
    if (editable(expected)) publish({ ...view, [field]: value, message: "" });
  }
  async function refresh(expected: ProfileView) {
    if (expected === view && lifetime.getRead() && !view.saving && !view.loading) await lifetime.reload();
  }
  async function commit(expected: ProfileView, onUpdated?: () => void) {
    const controller = lifetime.getRead();
    const proposed = proposal(expected);
    const admitted = lifetime.getSnapshot()?.session;
    if (!controller || !proposed || !admitted) return;
    publish({ ...view, saving: true, message: "" });
    let outcome: "saved" | "published" | "version" | null = null;
    let dispatched = false;
    try {
      if (!current(controller)) return;
      outcome = await executeProfileChange(recoveryPort, proposed.recovery, proposed.change, controller.signal, command => {
        if (!current(controller)) throw new Error("PROFILE_VIEW_RETIRED");
        dispatched = true;
        return save(storeId, actorId, command, controller.signal, admitted);
      }, decision => { outcome = decision; });
      if (!current(controller)) return;
      const message = outcome === "saved"
        ? "تم تأكيد العملية الأصلية لدى DSH وقراءة أحدث بيانات المتجر."
        : outcome === "published"
          ? "رفض DSH التعديل أثناء النشر. العملية الأصلية ما زالت معلقة؛ لا يُسمح بإنشاء عملية بديلة."
          : "رفض DSH الإصدار القديم. راجع أحدث البيانات قبل الحفظ مجددًا.";
      const recovery = await openProfileRecovery(recoveryPort, { actorId, storeId });
      if (!current(controller)) return;
      const profile = await read(storeId, actorId, controller.signal, admitted);
      if (!current(controller)) return;
      publish({ ...view, visit: {}, profile, recovery, name: profile.name, description: profile.description, saving: false, message });
      if (current(controller)) onUpdated?.();
    } catch (error) {
      if (!current(controller)) return;
      if (!dispatched && error instanceof Error && error.message === "PROFILE_RECOVERY_MISMATCH") {
        publish({ ...view, saving: false, message: "أدخل الاسم والوصف الأصليين للعملية المعلقة؛ لا يمكن استبدالها بعملية جديدة." });
      } else {
        publish({ ...initial, visit: {}, foreground: true, message: outcome === "saved" || outcome === "version"
          ? "حُسمت نتيجة العملية لدى DSH، لكن تعذّر إكمال الاسترداد أو قراءة أحدث البيانات. أعد القراءة."
          : "لم تتأكد نتيجة العملية. أعد القراءة للتحقق من سجل الاسترداد دون إنشاء عملية بديلة." });
      }
    }
  }

  return {
    getSnapshot: () => lifetime.getRead() ? view : initial, getServerSnapshot: () => initial,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    bindWorkspace: lifetime.bindWorkspace, editable, canSave, edit, refresh, commit,
  };
}
