import type { EmployeeRegistrationRecoveryPort } from "@bthwani/dsh";
import { useMobileAppearance } from "@bthwani/tamagui-config/appearance";
import { createRadioGroup } from "@bthwani/tamagui-config/radio-group";
import { CryptoDigestAlgorithm, digestStringAsync, randomUUID } from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import { useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import { AppState, Platform, Pressable, Text, TextInput, View } from "react-native";
import MerchantCapabilityScreen from "../../components/merchant-capability-screen";
import { withMutationRecoveryLock } from "../mutation-recovery/recovery-lock";
import { createEmployeeDirectoryController } from "./employee-directory-controller";
import { correctEmployeeProfile, readEmployeeDetail, readEmployeeHistory, readEmployees, saveEmployee } from "./employee-transport";

const secureOptions = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
const recoveryPort: EmployeeRegistrationRecoveryPort = {
  read: async key => Platform.OS === "web" ? window.localStorage.getItem(key) : SecureStore.getItemAsync(key, secureOptions),
  write: async (key, value) => {
    if (Platform.OS === "web") window.localStorage.setItem(key, value);
    else await SecureStore.setItemAsync(key, value, secureOptions);
  },
  lock: (key, action) => withMutationRecoveryLock(Platform.OS, key, action),
  digest: value => digestStringAsync(CryptoDigestAlgorithm.SHA256, value),
  randomUUID,
};
const filters = [[undefined, "كل السجلات"], ["NO_END_DATE", "دون تاريخ انتهاء"], ["HAS_END_DATE", "بتاريخ انتهاء"]] as const;
const profileLabels = [["displayName", "اسم الموظف"], ["department", "القسم"], ["jobTitle", "المسمى الوظيفي"]] as const;
const labels = [...profileLabels, ["startDate", "بداية العمل (YYYY-MM-DD)"]] as const;

function MerchantEmployees({ actorId, storeId }: Readonly<{ actorId: string; storeId: string }>) {
  const { theme } = useMobileAppearance();
  const controller = useMemo(() => createEmployeeDirectoryController({
    actorId, storeId, recoveryPort, readEmployees, readEmployeeDetail, saveEmployee, readEmployeeHistory, correctEmployeeProfile,
  }), [actorId, storeId]);
  const view = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getServerSnapshot);
  useLayoutEffect(() => {
    if (Platform.OS === "web") {
      const foreground = () => document.visibilityState === "visible" && document.hasFocus();
      const unmount = controller.mount(foreground());
      const reconcile = () => {
        if (foreground()) void controller.resume();
        else controller.suspend();
      };
      const conceal = () => controller.suspend();
      window.addEventListener("focus", reconcile);
      window.addEventListener("blur", conceal);
      document.addEventListener("visibilitychange", reconcile);
      return () => {
        window.removeEventListener("focus", reconcile);
        window.removeEventListener("blur", conceal);
        document.removeEventListener("visibilitychange", reconcile);
        unmount();
      };
    }
    let interacting = true;
    const unmount = controller.mount(AppState.currentState === "active");
    const listener = AppState.addEventListener("change", status => {
      if (status === "active" && interacting) void controller.resume();
      else controller.suspend();
    });
    const blur = Platform.OS === "android" ? AppState.addEventListener("blur", () => {
      interacting = false;
      controller.suspend();
    }) : undefined;
    const focus = Platform.OS === "android" ? AppState.addEventListener("focus", () => {
      interacting = true;
      if (AppState.currentState === "active") void controller.resume();
    }) : undefined;
    return () => { listener.remove(); blur?.remove(); focus?.remove(); unmount(); };
  }, [controller]);

  const { items, cursor, endState, detail, ready, busy, directoryError, message, draft, recovery, locked, profileDraft, profileOutcome, profileHistory } = view;
  const button = { minHeight: 44, justifyContent: "center" as const, paddingHorizontal: 12, borderWidth: 1, borderRadius: 10, borderColor: theme.borderColor };
  const input = { ...button, color: theme.color, backgroundColor: theme.surface };
  const filterRadio = createRadioGroup({
    values: filters.map(([value]) => value), selected: endState, disabled: busy || !ready, web: Platform.OS === "web",
    canSelect: () => controller.getSnapshot() === view && ready && !busy,
    onSelect: value => { void controller.selectFilter(view, value); },
  });

  if (!view.foreground) return <Text accessibilityLiveRegion="polite" style={{ color: theme.colorSecondary }}>
    يُحجب سجل الموظفين عند مغادرة الواجهة النشطة. عند العودة، تُراجع الصلاحية وتُقرأ السجلات من DSH مجددًا.
  </Text>;

  return <View testID="merchant-employees-directory" style={{ gap: 12, padding: 16, borderWidth: 1, borderColor: theme.borderColor, borderRadius: 14, backgroundColor: theme.surface }}>
    <Text accessibilityRole="header" style={{ color: theme.color, fontSize: 20, fontWeight: "700" }}>موظفو التاجر</Text>
    <Text style={{ color: theme.colorSecondary }}>سجل العاملين لدى مالك المتجر الفردي. تسجيل الموظف لا يمنحه حسابًا أو صلاحية متجر.</Text>
    <Pressable accessibilityRole="button" disabled={busy} onPress={() => void controller.refresh()} style={button}>
      <Text style={{ color: theme.interactiveText }}>{busy ? "جارٍ الاتصال بـ DSH…" : "تحديث سجل الموظفين"}</Text>
    </Pressable>
    {directoryError ? <Text accessibilityRole="alert" style={{ color: theme.warningText }}>{directoryError}</Text> : null}
    {message ? <Text accessibilityRole="alert" style={{ color: theme.warningText }}>{message}</Text> : null}
    {(ready || busy) ? <View accessibilityRole="radiogroup" accessibilityLabel="تصفية سجلات الموظفين" style={{ gap: 6 }}>
      {filters.map(([value, label]) =>
        <Pressable key={value ?? "ALL"} testID={"employee-end-filter-" + (value ?? "ALL")} {...filterRadio(value)} accessibilityLabel={label} style={button}>
          <Text style={{ color: theme.interactiveText }}>{label}</Text>
        </Pressable>)}
    </View> : null}
    {ready ? <View style={{ gap: 10 }}>
      {items.length === 0 ? <Text style={{ color: theme.colorSecondary }}>{endState ? "لا توجد سجلات مطابقة للتصفية." : "لا توجد سجلات موظفين."}</Text> : null}
      {items.map(item => <View key={item.id} style={{ gap: 4, padding: 10, borderWidth: 1, borderRadius: 8, borderColor: theme.borderColor }}>
        <Text style={{ color: theme.color, fontWeight: "700" }}>{item.displayName}</Text>
        <Text style={{ color: theme.colorSecondary }}>{item.department} · {item.jobTitle}</Text>
        <Text style={{ color: theme.colorSecondary }}>بداية العمل: {item.startDate} · {item.endDate ? "تاريخ انتهاء مسجل: " + item.endDate : "دون تاريخ انتهاء"}</Text>
        <Pressable accessibilityRole="button" accessibilityLabel={`تفاصيل الموظف ${item.displayName}`} disabled={busy} onPress={() => void controller.openDetail(view, item.id)} style={button}>
          <Text style={{ color: theme.interactiveText }}>التفاصيل وسجل التسجيل</Text>
        </Pressable>
      </View>)}
      {detail ? <View testID="merchant-employee-detail" style={{ gap: 4, padding: 12, borderWidth: 1, borderRadius: 8, borderColor: theme.borderColor }}>
        <Text accessibilityRole="header" style={{ color: theme.color, fontWeight: "700" }}>{detail.employee.displayName}</Text>
        <Text style={{ color: theme.colorSecondary }}>{detail.employee.department} · {detail.employee.jobTitle}</Text>
        <Text style={{ color: theme.colorSecondary }}>بداية العمل: {detail.employee.startDate} · {detail.employee.endDate ?? "دون تاريخ انتهاء"}</Text>
        <Text selectable style={{ color: theme.colorSecondary }}>معرّف الموظف: {detail.employee.id}</Text>
        <Text selectable style={{ color: theme.colorSecondary }}>المسجل: {detail.audit.registeredByActorId}</Text>
        <Text style={{ color: theme.colorSecondary }}>وقت التسجيل (UTC): {detail.audit.recordedAt}</Text>
        <Text accessibilityRole="header" style={{ color: theme.color, fontWeight: "700" }}>تصحيح الملف الوظيفي — الإصدار {detail.employee.version}</Text>
        <Text style={{ color: theme.colorSecondary }}>الاسم والقسم والمسمى الوظيفي فقط؛ لا يغيّر التصحيح تاريخ العمل أو صلاحيات الدخول.</Text>
        {profileDraft ? <View style={{ gap: 6 }}>
          {profileLabels.map(([name, label]) => {
            return <View key={name} style={{ gap: 4 }}>
              <Text style={{ color: theme.color }}>{label}</Text>
              <TextInput accessibilityLabel={"تصحيح " + label} value={profileDraft.profile[name]}
                editable={!busy && (profileOutcome === null || profileOutcome === "invalid")}
                onChangeText={value => controller.editProfile(view, name, value)} style={input} />
            </View>;
          })}
          <Text style={{ color: theme.color }}>سبب التصحيح</Text>
          <TextInput accessibilityLabel="سبب التصحيح" value={profileDraft.reason}
            editable={!busy && (profileOutcome === null || profileOutcome === "invalid")}
            onChangeText={value => controller.editProfile(view, "reason", value)} style={input} />
          <Pressable accessibilityRole="button" testID="merchant-employee-profile-save" disabled={!controller.canCorrectProfile(view)}
            accessibilityState={{ disabled: !controller.canCorrectProfile(view) }}
            onPress={() => void controller.correctProfile(view)} style={{ ...button, backgroundColor: theme.actionBackground }}>
            <Text style={{ color: theme.onAction, fontWeight: "700" }}>{profileOutcome === "unknown" ? "إعادة تأكيد التصحيح نفسه" : "حفظ التصحيح"}</Text>
          </Pressable>
        </View> : null}
        <Text accessibilityRole="header" style={{ color: theme.color, fontWeight: "700" }}>سجل تصحيحات الملف الوظيفي</Text>
        <Pressable accessibilityRole="button" disabled={busy} onPress={() => void controller.loadProfileHistory(view)} style={button}>
          <Text style={{ color: theme.interactiveText }}>{profileHistory ? "إعادة قراءة أحدث التصحيحات" : "قراءة سجل التصحيحات"}</Text>
        </Pressable>
        {profileHistory ? <View style={{ gap: 8 }}>
          {profileHistory.items.length === 0 ? <Text style={{ color: theme.colorSecondary }}>لا توجد تصحيحات مسجلة في هذه الصفحة.</Text> : null}
          {profileHistory.items.map(event => <View key={event.version} style={{ gap: 4, padding: 8, borderWidth: 1, borderColor: theme.borderColor, borderRadius: 8 }}>
            <Text style={{ color: theme.color, fontWeight: "700" }}>الإصدار {event.version} — {event.reason}</Text>
            <Text style={{ color: theme.colorSecondary }}>قبل: {event.before.displayName} · {event.before.department} · {event.before.jobTitle}</Text>
            <Text style={{ color: theme.colorSecondary }}>بعد: {event.after.displayName} · {event.after.department} · {event.after.jobTitle}</Text>
            <Text selectable style={{ color: theme.colorSecondary }}>بواسطة: {event.changedByActorId}</Text>
            <Text style={{ color: theme.colorSecondary }}>وقت التصحيح (UTC): {event.recordedAt}</Text>
          </View>)}
          {profileHistory.nextBeforeVersion !== null ? <Pressable accessibilityRole="button" disabled={busy}
            onPress={() => void controller.loadProfileHistory(view, profileHistory.nextBeforeVersion ?? undefined)} style={button}>
            <Text style={{ color: theme.interactiveText }}>عرض التصحيحات الأقدم</Text>
          </Pressable> : null}
        </View> : null}
        <Pressable accessibilityRole="button" disabled={busy} onPress={() => controller.closeDetail(view)} style={button}><Text style={{ color: theme.interactiveText }}>إغلاق التفاصيل</Text></Pressable>
      </View> : null}
      {cursor ? <Pressable accessibilityRole="button" disabled={busy} onPress={() => void controller.loadMore(view)} style={button}>
        <Text style={{ color: theme.interactiveText }}>عرض المزيد</Text>
      </Pressable> : null}
      <Text accessibilityRole="header" style={{ color: theme.color, fontWeight: "700" }}>تسجيل موظف</Text>
      {recovery?.attempt && !recovery.attempt.settled ? <Text style={{ color: theme.warningText }}>توجد محاولة سابقة. أدخل بياناتها الأصلية لإعادة التأكيد.</Text> : null}
      {labels.map(([name, label]) => <View key={name} style={{ gap: 4 }}>
        <Text style={{ color: theme.color }}>{label}</Text>
        <TextInput accessibilityLabel={label} value={draft[name]} maxLength={name === "startDate" ? 10 : undefined}
          editable={!busy && !locked && !!recovery} onChangeText={value => controller.edit(view, name, value)} style={input} />
      </View>)}
      <Pressable accessibilityRole="button" disabled={!controller.canSave(view)}
        onPress={() => void controller.save(view)} style={{ ...button, backgroundColor: theme.actionBackground }}>
        <Text style={{ color: theme.onAction, fontWeight: "700", textAlign: "center" }}>{recovery?.attempt && !recovery.attempt.settled ? "إعادة تأكيد التسجيل" : "حفظ سجل الموظف"}</Text>
      </Pressable>
    </View> : null}
  </View>;
}

export default function EmployeesScreen({ actorId, storeId }: Readonly<{ actorId?: string; storeId?: string }> = {}) {
  if (!actorId || !storeId) return <MerchantCapabilityScreen title="الموظفون" message="افتح سجل الموظفين من تفاصيل متجر تملكه في مساحة التاجر الموثقة." />;
  return <MerchantEmployees key={JSON.stringify([actorId, storeId])} actorId={actorId} storeId={storeId} />;
}
