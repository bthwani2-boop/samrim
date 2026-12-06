import { useMobileAppearance } from "@bthwani/tamagui-config/appearance";
import * as Crypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import { useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import { ActivityIndicator, Platform, Pressable, Text, TextInput, View } from "react-native";
import type { MerchantWorkspaceAccess } from "../access/entry-access";
import { withNativeMerchantCommand } from "../mutation-recovery/native-command-exclusion";
import { createStoreProfileController } from "./store-profile-controller";
import { readStoreProfile, saveStoreProfile } from "./store-profile-transport";

const recoveryPort = {
  read: async (key: string) => Platform.OS === "web" ? window.localStorage.getItem(key) : SecureStore.getItemAsync(key, { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY }),
  write: async (key: string, value: string) => { await (Platform.OS === "web" ? window.localStorage.setItem(key, value) : SecureStore.setItemAsync(key, value, { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY })); },
  lock: async <T,>(key: string, action: () => Promise<T>): Promise<T> => {
    if (Platform.OS !== "web") return withNativeMerchantCommand(Platform.OS, key, action);
    if (!navigator.locks) throw Error("MUTATION_RECOVERY_LOCK_UNAVAILABLE");
    return navigator.locks.request(key, action);
  },
  digest: (value: string) => Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, value),
  randomUUID: Crypto.randomUUID,
};

type Props = Readonly<{ access: MerchantWorkspaceAccess; storeId: string; actorId: string; onUpdated?: (() => void) | undefined }>;

function StoreProfileScope({ access, storeId, actorId, onUpdated }: Props) {
  const { theme } = useMobileAppearance();
  const controller = useMemo(() => createStoreProfileController({
    actorId, storeId, recoveryPort, read: readStoreProfile, save: saveStoreProfile,
  }), [actorId, storeId]);
  const view = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getServerSnapshot);
  useLayoutEffect(() => controller.bindWorkspace(access), [controller, access]);
  const { profile, recovery, name, description, saving } = view;
  const pending = recovery?.record && !recovery.record.attempt.settled ? recovery.record : null;
  const editable = controller.editable(view);
  const canSave = controller.canSave(view);
  const control = { minHeight: 44, borderColor: theme.borderColor, borderWidth: 1, borderRadius: 10, padding: 12 };
  if (!view.foreground) return <Text style={{ color: theme.colorSecondary }}>تُحجب بيانات المتجر حتى التحقق من صلاحية الحساب والمتجر.</Text>;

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
      <TextInput accessibilityLabel={pending ? "الاسم في العملية الأصلية" : "اسم المتجر"} value={name} onChangeText={value => controller.edit(view, "name", value)} editable={editable} maxLength={240} style={{ ...control, color: theme.color }} />
      <Text style={{ color: theme.color }}>{pending ? "الوصف في العملية الأصلية" : "وصف المتجر"}</Text>
      <TextInput accessibilityLabel={pending ? "الوصف في العملية الأصلية" : "وصف المتجر"} value={description} onChangeText={value => controller.edit(view, "description", value)} editable={editable} multiline maxLength={2000} style={{ ...control, color: theme.color, minHeight: 88, textAlignVertical: "top" }} />
      {pending || !profile.published ? <Pressable accessibilityRole="button" accessibilityState={{ disabled: !canSave }} disabled={!canSave} style={{ ...control, opacity: canSave ? 1 : 0.5 }} onPress={() => void controller.commit(view, onUpdated)}>
        <Text style={{ color: theme.interactiveText }}>{pending ? "التحقق من الحفظ السابق" : "حفظ بيانات المتجر"}</Text>
      </Pressable> : null}
    </> : null}
    {!saving && !view.loading ? <Pressable accessibilityRole="button" style={control} onPress={() => void controller.refresh(view)}>
      <Text style={{ color: theme.interactiveText }}>تحديث بيانات المتجر</Text>
    </Pressable> : null}
  </View>;
}

export default function StoreProfile({ access, storeId = "", actorId = "", onUpdated }: Readonly<{ access?: MerchantWorkspaceAccess; storeId?: string; actorId?: string; onUpdated?: (() => void) | undefined }> = {}) {
  const { theme } = useMobileAppearance();
  if (!access || !actorId || !storeId) return <Text style={{ color: theme.colorSecondary }}>اختر متجرًا من متاجري لعرض بياناته.</Text>;
  return <StoreProfileScope key={JSON.stringify([actorId, storeId])} access={access} storeId={storeId} actorId={actorId} onUpdated={onUpdated} />;
}
