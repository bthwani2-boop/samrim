import { type MerchantStoreProfile, validMerchantStoreProfileChange } from "@bthwani/dsh";
import { type MerchantStoreVisit, type MerchantWorkspaceAccess, merchantStoreVisit, sameMerchantStoreVisit } from "../access/entry-access";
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
  let visit: MerchantStoreVisit | null = null;
  const listeners = new Set<() => void>();

  function publish(next: ProfileView) {
    view = Object.freeze(next);
    for (const listener of listeners) listener();
  }
  function admittedVisit() {
    return binding ? merchantStoreVisit(binding.source.getSnapshot(), actorId, storeId) : null;
  }
  function current(controller: AbortController) {
    return active === controller && !controller.signal.aborted && sameMerchantStoreVisit(visit, admittedVisit());
  }
  function retire() {
    const previous = active;
    active = null;
    visit = null;
    previous?.abort();
    if (!active && view !== initial) publish(initial);
  }
  async function load() {
    const admitted = admittedVisit();
    if (!admitted) return;
    const previous = active;
    const controller = new AbortController();
    active = controller;
    visit = admitted;
    previous?.abort();
    if (!current(controller)) return;
    publish({ ...initial, visit: {}, foreground: true, loading: true });
    if (!current(controller)) return;
    try {
      const [profile, recovery] = await Promise.all([
        read(storeId, actorId, controller.signal, admitted.session),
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
      if (active && !current(active)) retire();
      if (binding === owned && !active && admittedVisit()) void load();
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
    if (expected === view && active && current(active) && !view.saving && !view.loading) await load();
  }
  async function commit(expected: ProfileView, onUpdated?: () => void) {
    const controller = active;
    const proposed = proposal(expected);
    const admitted = visit?.session;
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
    getSnapshot: () => active && current(active) ? view : initial, getServerSnapshot: () => initial,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    bindWorkspace, editable, canSave, edit, refresh, commit,
  };
}
