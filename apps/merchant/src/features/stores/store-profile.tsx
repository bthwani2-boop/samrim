import { type MerchantStoreProfile, validMerchantStoreProfileChange } from "@bthwani/dsh";
import { useMobileAppearance } from "@bthwani/tamagui-config/appearance";
import { CryptoDigestAlgorithm, digestStringAsync, randomUUID } from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import { useLayoutEffect, useRef, useState } from "react";
import { ActivityIndicator, Platform, Pressable, Text, TextInput, View } from "react-native";
import { withMutationRecoveryLock } from "../mutation-recovery/recovery-lock";
import { claimProfileChange, openProfileRecovery, type ProfileRecovery, type ProfileRecoveryPort, profileRejection, settleProfileChange } from "./store-profile-recovery";
import { readStoreProfile, saveStoreProfile } from "./store-profile-transport";

const secureOptions = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
const recoveryPort: ProfileRecoveryPort = {
  read: async key => Platform.OS === "web" ? window.localStorage.getItem(key) : SecureStore.getItemAsync(key, secureOptions),
  write: async (key, value) => {
    if (Platform.OS === "web") window.localStorage.setItem(key, value);
    else await SecureStore.setItemAsync(key, value, secureOptions);
  },
  lock: (key, action) => withMutationRecoveryLock(Platform.OS, key, action),
  digest: value => digestStringAsync(CryptoDigestAlgorithm.SHA256, value),
  randomUUID,
};

type Props = Readonly<{ storeId: string; actorId: string; onUpdated?: (() => void) | undefined }>;
type ViewState = {
  revision: number;
  profile: MerchantStoreProfile | null;
  recovery: ProfileRecovery | null;
  loading: boolean;
  message: string;
};

function StoreProfileScope({ storeId, actorId, onUpdated }: Props) {
  const { theme } = useMobileAppearance();
  const [view, setView] = useState<ViewState>({ revision: -1, profile: null, recovery: null, loading: true, message: "" });
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [saving, setSaving] = useState(false);
  const [reload, setReload] = useState(0);
  const active = useRef<AbortController | null>(null);
  const busy = useRef(false);

  useLayoutEffect(() => {
    const controller = new AbortController();
    active.current = controller;
    busy.current = false;
    setSaving(false);
    setName("");
    setDescription("");
    setView({ revision: reload, profile: null, recovery: null, loading: true, message: "" });
    const current = () => !controller.signal.aborted && active.current === controller;
    void Promise.all([
      readStoreProfile(storeId, actorId, controller.signal),
      openProfileRecovery(recoveryPort, { actorId, storeId }),
    ]).then(([profile, recovery]) => {
      if (!current()) return;
      setName(profile.name);
      setDescription(profile.description);
      setView({ revision: reload, profile, recovery, loading: false, message: "" });
    }).catch(() => {
      if (current()) setView({ revision: reload, profile: null, recovery: null, loading: false, message: "تعذّر التحقق من بيانات المتجر أو سجل استرداد الحفظ. أعد القراءة." });
    });
    return () => { controller.abort(); if (active.current === controller) active.current = null; };
  }, [storeId, actorId, reload]);

  const { profile, recovery } = view;
  const pending = recovery?.record && !recovery.record.attempt.settled ? recovery.record : null;
  const draft = profile ? {
    operationId: "profile-draft",
    expectedVersion: pending?.expectedVersion ?? profile.version,
    name: name.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, ""),
    description: description.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, ""),
  } : null;
  const changed = !!profile && !!draft && (draft.name !== profile.name || draft.description !== profile.description);
  // A published Store admits recovery only, never a new generation. The
  // existing recovery lock and fingerprint bind the original operation.
  const editable = !!profile && !saving && (pending !== null || !profile.published);
  const canSave = view.revision === reload && editable && !!recovery && (pending !== null || changed) && validMerchantStoreProfileChange(draft);
  const control = { minHeight: 44, borderColor: theme.borderColor, borderWidth: 1, borderRadius: 10, padding: 12 };

  function refresh() {
    if (busy.current) return;
    active.current?.abort();
    setView({ revision: reload, profile: null, recovery: null, loading: true, message: "" });
    setReload(value => value + 1);
  }

  async function save() {
    const controller = active.current;
    if (!controller || controller.signal.aborted || busy.current || !canSave || !recovery || !draft) return;
    busy.current = true;
    setSaving(true);
    const current = () => !controller.signal.aborted && active.current === controller;
    let outcome: "saved" | "published" | "version" | null = null;
    let claimed = false;
    try {
      const result = await claimProfileChange(recoveryPort, recovery, draft, controller.signal);
      claimed = true;
      controller.signal.throwIfAborted();
      try {
        await saveStoreProfile(storeId, actorId, result.command, controller.signal);
        outcome = "saved";
      } catch (error) {
        outcome = profileRejection(error);
        if (!outcome) throw error;
      }
      // Publication may be withdrawn later. Keep that operation pending;
      // only the exact receipt or a stale version permits settlement.
      if (outcome !== "published") await settleProfileChange(recoveryPort, result.recovery);
      if (!current()) return;
      const [fresh, reopened] = await Promise.all([
        readStoreProfile(storeId, actorId, controller.signal),
        openProfileRecovery(recoveryPort, { actorId, storeId }),
      ]);
      if (!current()) return;
      setName(fresh.name);
      setDescription(fresh.description);
      const message = outcome === "saved"
        ? "تم تأكيد العملية الأصلية لدى DSH وقراءة أحدث بيانات المتجر."
        : outcome === "published"
          ? "رفض DSH التعديل أثناء النشر. العملية الأصلية ما زالت معلقة؛ لا يُسمح بإنشاء عملية بديلة."
          : "رفض DSH الإصدار القديم. راجع أحدث البيانات قبل الحفظ مجددًا.";
      setView({ revision: reload, profile: fresh, recovery: reopened, loading: false, message });
      onUpdated?.();
    } catch (error) {
      if (!current()) return;
      if (!claimed && error instanceof Error && error.message === "PROFILE_RECOVERY_MISMATCH") {
        setView(previous => ({ ...previous, message: "أدخل الاسم والوصف الأصليين للعملية المعلقة؛ لا يمكن استبدالها بعملية جديدة." }));
      } else {
        setName("");
        setDescription("");
        setView({ revision: reload, profile: null, recovery: null, loading: false, message: outcome === "saved" || outcome === "version"
          ? "حُسمت نتيجة العملية لدى DSH، لكن تعذّر إكمال الاسترداد أو قراءة أحدث البيانات. أعد القراءة."
          : "لم تتأكد نتيجة العملية. أعد القراءة للتحقق من سجل الاسترداد دون إنشاء عملية بديلة." });
      }
    } finally {
      if (current()) { busy.current = false; setSaving(false); }
    }
  }

  return <View testID="merchant-store-profile" style={{ gap: 10, padding: 16, borderWidth: 1, borderRadius: 14, borderColor: theme.borderColor, backgroundColor: theme.surface }}>
    <Text accessibilityRole="header" style={{ color: theme.color, fontSize: 20, fontWeight: "700" }}>بيانات المتجر</Text>
    {view.loading ? <ActivityIndicator accessibilityLabel="جارٍ قراءة بيانات المتجر" color={theme.interactiveText} /> : null}
    {view.message ? <Text accessibilityRole="alert" style={{ color: theme.warningText }}>{view.message}</Text> : null}
    {profile ? <>
      <Text style={{ color: theme.colorSecondary }}>معرّف المتجر: {profile.storeId} · الإصدار {profile.version}</Text>
      {profile.published ? <Text style={{ color: theme.colorSecondary }}>بيانات المتجر المنشور للقراءة فقط.</Text> : null}
      {pending ? <>
        <Text accessibilityRole="alert" style={{ color: theme.warningText }}>توجد عملية حفظ معلقة بالإصدار {pending.expectedVersion}. أدخل الاسم والوصف الأصليين للتحقق من نتيجتها فقط. لا يُحفظ النص محليًا.</Text>
        <Text style={{ color: theme.colorSecondary }}>الاسم الحالي: {profile.name}</Text>
        <Text style={{ color: theme.colorSecondary }}>الوصف الحالي: {profile.description}</Text>
      </> : null}
      <Text style={{ color: theme.color }}>{pending ? "الاسم في العملية الأصلية" : "اسم المتجر"}</Text>
      <TextInput accessibilityLabel={pending ? "الاسم في العملية الأصلية" : "اسم المتجر"} value={name} onChangeText={setName} editable={editable} maxLength={240} style={{ ...control, color: theme.color }} />
      <Text style={{ color: theme.color }}>{pending ? "الوصف في العملية الأصلية" : "وصف المتجر"}</Text>
      <TextInput accessibilityLabel={pending ? "الوصف في العملية الأصلية" : "وصف المتجر"} value={description} onChangeText={setDescription} editable={editable} multiline maxLength={2000} style={{ ...control, color: theme.color, minHeight: 88, textAlignVertical: "top" }} />
      {pending || !profile.published ? <Pressable accessibilityRole="button" accessibilityState={{ disabled: !canSave }} disabled={!canSave} style={{ ...control, opacity: canSave ? 1 : 0.5 }} onPress={() => void save()}>
        <Text style={{ color: theme.interactiveText }}>{pending ? "التحقق من الحفظ السابق" : "حفظ بيانات المتجر"}</Text>
      </Pressable> : null}
    </> : null}
    {!saving && !view.loading ? <Pressable accessibilityRole="button" style={control} onPress={refresh}>
      <Text style={{ color: theme.interactiveText }}>تحديث بيانات المتجر</Text>
    </Pressable> : null}
  </View>;
}

export default function StoreProfile({ storeId = "", actorId = "", onUpdated }: Readonly<{ storeId?: string; actorId?: string; onUpdated?: (() => void) | undefined }> = {}) {
  const { theme } = useMobileAppearance();
  if (!actorId || !storeId) return <Text style={{ color: theme.colorSecondary }}>اختر متجرًا من متاجري لعرض بياناته.</Text>;
  return <StoreProfileScope key={JSON.stringify([actorId, storeId])} storeId={storeId} actorId={actorId} onUpdated={onUpdated} />;
}
