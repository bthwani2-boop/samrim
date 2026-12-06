import type { StoreOperationalAvailability } from "@bthwani/dsh";
import { useMobileAppearance } from "@bthwani/tamagui-config/appearance";
import * as Crypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import { useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import { ActivityIndicator, Platform, Pressable, Text, TextInput, View } from "react-native";
import type { MerchantWorkspaceAccess } from "../access/entry-access";
import { withNativeMerchantCommand } from "../mutation-recovery/native-command-exclusion";
import { clock, createStoreAvailabilityController, type ScheduleDraft } from "./store-availability-controller";
import { readMerchantAvailability, saveMerchantAvailability } from "./store-availability-transport";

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

const weekdays = ["الأحد", "الإثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت"];

function pauseTime(snapshot: StoreOperationalAvailability): string {
  if (!snapshot.pausedUntil) return "لا يوجد إيقاف مؤقت مسجل";
  try {
    return new Intl.DateTimeFormat("ar", { timeZone: snapshot.timezone,
      numberingSystem: "latn", hourCycle: "h23", dateStyle: "medium", timeStyle: "short" })
      .format(new Date(snapshot.pausedUntil));
  } catch { return "تعذّر عرض وقت الإيقاف المسجل"; }
}

function AvailabilityScope({ access, storeId, actorId }: { access: MerchantWorkspaceAccess; storeId: string; actorId: string }) {
  const { theme } = useMobileAppearance();
  const controller = useMemo(() => createStoreAvailabilityController({ actorId, storeId, port: recoveryPort,
    read: readMerchantAvailability, save: saveMerchantAvailability }), [actorId, storeId]);
  const view = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getServerSnapshot);
  useLayoutEffect(() => controller.bindWorkspace(access), [controller, access]);
  const { snapshot, minutes, reason, schedule, saving, notice } = view;
  const pending = view.recovery?.record && !view.recovery.record.attempt.settled ? view.recovery.record : null;
  const paused = Boolean(snapshot?.pausedUntil && Date.parse(snapshot.pausedUntil) > Date.now());
  const canSave = controller.canSave(view, paused);
  const visible = view;
  const text = { color: theme.color };
  const secondary = { color: theme.colorSecondary };
  const control = { minHeight: 44, paddingHorizontal: 12, borderWidth: 1, borderColor: theme.borderColor, borderRadius: 10 };
  const setSchedule = (change: (current: ScheduleDraft | null) => ScheduleDraft | null) =>
    controller.edit(view, current => ({ schedule: change(current.schedule) }));
  if (!view.foreground) return <Text style={secondary}>تُحجب بيانات الإتاحة حتى التحقق من صلاحية الحساب والمتجر.</Text>;
  return (
    <View testID="merchant-store-availability" style={{
      padding: 16, gap: 12, borderRadius: 14, borderWidth: 1,
      borderColor: theme.borderColor, backgroundColor: theme.surface,
    }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
        <Text accessibilityRole="header" style={{ ...text, fontSize: 20, fontWeight: "700" }}>ساعات العمل والإيقاف المؤقت</Text>
      </View>
      {visible.loading ? <ActivityIndicator accessibilityLabel="جارٍ قراءة إتاحة المتجر" color={theme.interactiveText} /> : null}
      {visible.error ? <Text testID="merchant-availability-error" accessibilityRole="alert" style={{ color: theme.dangerText }}>
        {visible.error === "DENIED" ? "لا تتوفر صلاحية قراءة إتاحة هذا المتجر. أعد التحقق من حسابك ومتاجرك."
          : "تعذّر تأكيد إتاحة المتجر. أعد المحاولة عند استعادة الاتصال."}
      </Text> : null}
      {visible.error ? (
        <Pressable accessibilityRole="button" accessibilityLabel="إعادة محاولة قراءة إتاحة المتجر"
          disabled={visible.loading || saving} onPress={() => void controller.refresh(view)}
          style={{ ...control, alignSelf: "flex-start", justifyContent: "center" }}>
          <Text style={{ color: theme.interactiveText }}>إعادة المحاولة</Text>
        </Pressable>
      ) : null}
      {notice ? <Text accessibilityRole="alert" style={{ color: theme.warningText }}>{notice}</Text> : null}
      {visible.snapshot ? <View testID="merchant-availability-snapshot" style={{ gap: 10 }}>
        <Text style={secondary}>الأوقات حسب المنطقة الزمنية للمتجر: {visible.snapshot.timezone}</Text>
        <Text style={text}>مدة التجهيز: {visible.snapshot.weekly === null ? "لم تُحدد بعد" : `${visible.snapshot.preparationMinutes} دقيقة`}</Text>
        <Text style={text}>الإيقاف المؤقت حتى: {pauseTime(visible.snapshot)}</Text>
        {visible.snapshot.weekly === null ? <Text style={secondary}>لم يُحدد جدول أسبوعي.</Text>
          : visible.snapshot.weekly.length === 0 ? <Text style={text}>مغلق طوال الأسبوع حسب الجدول المسجل.</Text>
          : visible.snapshot.weekly.map(period => <View key={`${period.weekday}-${period.opens}-${period.closes}`}
            style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", gap: 8 }}>
            <Text style={text}>{weekdays[period.weekday]}</Text>
            <Text style={text}>{clock(period.opens)} – {clock(period.closes)}{period.closes <= period.opens ? " (اليوم التالي)" : ""}</Text>
          </View>)}
        <Text style={secondary}>إصدار السجل: {visible.snapshot.version}</Text>
        {visible.snapshot.reason ? <Text style={secondary}>سبب آخر تعديل: {visible.snapshot.reason}</Text> : null}
        <Text style={secondary}>هذا جدول التشغيل المسجل؛ قبول الطلبات يعتمد أيضًا على جاهزية المتجر والخدمة لدى DSH.</Text>
        {actorId && snapshot && !schedule ? (
          <Pressable accessibilityRole="button" disabled={saving || pending !== null}
            onPress={() => controller.beginSchedule(view)} style={{ ...control, alignSelf: "flex-start", justifyContent: "center" }}>
            <Text style={{ color: theme.interactiveText }}>{snapshot.weekly === null ? "إعداد الدوام" : "تعديل الدوام والتجهيز"}</Text>
          </Pressable>
        ) : null}
        {pending ? <Text accessibilityRole="alert" style={{ color: theme.warningText }}>توجد عملية حفظ معلقة بالإصدار {pending.expectedVersion}. أعد إدخال الجدول ومدة التجهيز والسبب الأصليين. موعد الإيقاف الأصلي: {pending.pausedUntil ?? "لا يوجد"}؛ لن يُنشأ معرّف جديد.</Text> : null}
        {actorId && schedule ? (
          <View style={{ gap: 12 }}>
            <Text accessibilityRole="header" style={{ ...text, fontWeight: "700" }}>الدوام الأسبوعي</Text>
            <Text style={secondary}>أدخل الأوقات بصيغة ٢٤ ساعة. حدّد الإغلاق إذا لم تكن هناك أي فترات عمل.</Text>
            {weekdays.map((day, weekday) => (
              <View key={day} style={{ gap: 8, paddingTop: 8, borderTopWidth: 1, borderColor: theme.borderColor }}>
                <Text style={{ ...text, fontWeight: "600" }}>{day}</Text>
                {schedule.periods.filter(period => period.weekday === weekday).map((period, index) => (
                  <View key={period.id} style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
                    {(["opens", "closes"] as const).map(field => {
                      const label = field === "opens" ? "الفتح" : "الإغلاق";
                      return <TextInput key={field} editable={!saving} value={period[field]}
                        accessibilityLabel={`وقت ${label} يوم ${day} للفترة ${index + 1}`}
                        placeholder={label + " ٠٠:٠٠"} placeholderTextColor={theme.colorSecondary}
                        maxLength={5} onChangeText={value => setSchedule(current => current && ({
                          ...current, periods: current.periods.map(item => item.id === period.id
                            ? { ...item, [field]: value } : item),
                        }))} style={{ ...control, ...text, minWidth: 115 }} />;
                    })}
                    <Pressable accessibilityRole="button" accessibilityLabel={`حذف الفترة ${index + 1} يوم ${day}`}
                      disabled={saving} onPress={() => setSchedule(current => current && ({
                        ...current, periods: current.periods.filter(item => item.id !== period.id),
                      }))} style={{ ...control, justifyContent: "center" }}>
                      <Text style={{ color: theme.dangerText }}>حذف</Text>
                    </Pressable>
                  </View>
                ))}
                <Pressable accessibilityRole="button" accessibilityLabel={`إضافة فترة يوم ${day}`}
                  disabled={saving} onPress={() => {
                    const period = { id: recoveryPort.randomUUID(), weekday, opens: "", closes: "" };
                    setSchedule(current => current && ({
                      ...current, periods: [...current.periods, period], closedWeek: false,
                    }));
                  }} style={{ ...control, alignSelf: "flex-start", justifyContent: "center" }}>
                  <Text style={{ color: theme.interactiveText }}>إضافة فترة</Text>
                </Pressable>
              </View>
            ))}
            {schedule.periods.length === 0 ? (
              <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: schedule.closedWeek }}
                disabled={saving} onPress={() => setSchedule(current => current && ({
                  ...current, closedWeek: !current.closedWeek,
                }))} style={{ ...control, alignSelf: "flex-start", justifyContent: "center" }}>
                <Text style={text}>{schedule.closedWeek ? "✓ " : ""}إغلاق طوال الأسبوع</Text>
              </Pressable>
            ) : null}
            <TextInput editable={!saving} value={schedule.preparation} keyboardType="number-pad" maxLength={4}
              accessibilityLabel="مدة التجهيز بالدقائق" placeholder="مدة التجهيز بالدقائق"
              placeholderTextColor={theme.colorSecondary}
              onChangeText={value => setSchedule(current => current && ({ ...current, preparation: value }))}
              style={{ ...control, ...text }} />
          </View>
        ) : null}
        {actorId && snapshot && (pending || schedule || snapshot.weekly !== null) ? (
          <View style={{ gap: 8 }}>
            {!schedule ? <Text accessibilityRole="header" style={{ ...text, fontWeight: "700" }}>
              {paused ? "إنهاء الإيقاف المؤقت" : "إيقاف استقبال الطلبات مؤقتًا"}
            </Text> : null}
            {!pending && !schedule && !paused ? (
              <TextInput value={minutes} onChangeText={value => controller.edit(view, () => ({ minutes: value }))} editable={!saving}
                accessibilityLabel="مدة الإيقاف بالدقائق" placeholder="مدة الإيقاف بالدقائق"
                keyboardType="number-pad" maxLength={6} placeholderTextColor={theme.colorSecondary} style={{ ...control, ...text }} />
            ) : null}
            <TextInput value={reason} onChangeText={value => controller.edit(view, () => ({ reason: value }))} editable={!saving}
              accessibilityLabel="سبب التغيير" placeholder="سبب التغيير" maxLength={300}
              placeholderTextColor={theme.colorSecondary} style={{ ...control, ...text }} />
            <Pressable accessibilityRole="button" accessibilityState={{ disabled: !canSave, busy: saving }}
              disabled={!canSave} onPress={() => void controller.commit(view, paused)} style={{ ...control, justifyContent: "center",
                alignSelf: "flex-start", backgroundColor: theme.actionBackground, opacity: canSave ? 1 : 0.6 }}>
              <Text style={{ color: theme.onAction }}>{saving ? "جارٍ التحقق…" : pending ? "إعادة التحقق من الحفظ"
                : schedule ? "حفظ الدوام والتجهيز" : paused ? "إنهاء الإيقاف" : "تأكيد الإيقاف المؤقت"}</Text>
            </Pressable>
            {schedule && !pending ? <Pressable accessibilityRole="button" onPress={() => controller.cancelSchedule(view)} style={{ ...control, alignSelf: "flex-start", justifyContent: "center" }}>
              <Text style={{ color: theme.interactiveText }}>إلغاء تعديل الدوام</Text>
            </Pressable> : null}
          </View>
        ) : null}
      </View> : null}
    </View>
  );
}

export default function StoreAvailability({ access, storeId = "", actorId = "" }: { access?: MerchantWorkspaceAccess; storeId?: string; actorId?: string } = {}) {
  const { theme } = useMobileAppearance();
  if (!access || !storeId || !actorId) return <Text style={{ color: theme.colorSecondary }}>اختر متجرًا من متاجري لعرض إتاحته التشغيلية.</Text>;
  return <AvailabilityScope key={JSON.stringify([actorId, storeId])} access={access} storeId={storeId} actorId={actorId} />;
}
