import { useMobileAppearance } from "@bthwani/expo-experience/appearance";
import { Link } from "expo-router";
import { Pressable, ScrollView, Text, View } from "react-native";
import { formatExactYer } from "../../components/format-exact-yer";
import { walletDisplayAmounts } from "./wallet-amounts";
import type { WalletView } from "./wallet-lifecycle";

type Props = Readonly<{
  view: WalletView;
  refresh: () => void;
  loadMore: () => void;
  native: boolean;
}>;

// One view; admission, polling and continuation belong to wallet-lifecycle.
export default function WalletContent({ view, refresh, loadMore, native }: Props) {
  const { theme } = useMobileAppearance();
  const { balance, history, loadingMore, moreError } = view;
  const amounts = balance?.kind === "ready" ? walletDisplayAmounts(balance.balance) : null;
  const idPrefix = native ? "native-wallet" : "wallet";
  const card = { padding: 20, gap: 10, borderRadius: 14, borderWidth: 1,
    borderColor: theme.borderColor, backgroundColor: theme.surface };
  const action = { minHeight: 44, justifyContent: "center" as const, alignSelf: "flex-start" as const };

  return (
    <ScrollView contentContainerStyle={{ padding: 24, gap: 16, width: "100%", maxWidth: 720, alignSelf: "center" }}>
      <Text accessibilityRole="header" style={{ color: theme.color, fontSize: 26, fontWeight: "700" }}>المحفظة</Text>
      <View style={card}>
        {amounts ? <>
          <Text style={{ color: theme.colorSecondary }}>الرصيد المسجّل في المحفظة (البيئة التجريبية)</Text>
          <Text testID={`${idPrefix}-balance`} style={{ color: theme.color, fontSize: 30, fontWeight: "700" }}>
            {amounts.posted} ريال يمني
          </Text>
          <Text testID={`${idPrefix}-reserved`} style={{ color: theme.colorSecondary }}>
            المبلغ المحجوز: {amounts.reserved} ريال يمني
          </Text>
          <Text testID={`${idPrefix}-available`} style={{ color: theme.colorSecondary }}>
            المتاح بعد الحجوزات: {amounts.available} ريال يمني
          </Text>
          <Pressable accessibilityRole="button" onPress={refresh} style={action}>
            <Text style={{ color: theme.interactiveText }}>تحديث الرصيد والسجل</Text>
          </Pressable>
        </> : (
          <Text accessibilityLiveRegion="polite" style={{ color: theme.color }}>
            {balance?.kind === "signed-out" ? "سجّل الدخول بحساب العميل لعرض محفظتك."
              : balance?.kind === "unavailable" ? "تعذّر التحقق من الرصيد لدى خدمة المحفظة."
                : "جارٍ التحقق من الرصيد…"}
          </Text>
        )}
      </View>
      {amounts ? <View style={card}>
        <Text accessibilityRole="header" style={{ color: theme.color, fontSize: 19, fontWeight: "700" }}>سجل التمويل المؤكد</Text>
        {history?.kind === "ready" ? <>
          {history.history.items.length === 0 ? (
            <Text style={{ color: theme.colorSecondary }}>لا توجد عمليات تمويل مؤكدة حتى الآن.</Text>
          ) : history.history.items.map(item => (
            <View key={item.fundingId} style={{ gap: 4, paddingVertical: 6 }}>
              <Text style={{ color: theme.color }}>
                {item.reversesFundingId ? "عكس تمويل −" : "تمويل +"} {formatExactYer(item.amountYer)} ريال يمني
              </Text>
              <Text style={{ color: theme.colorSecondary }}>معرّف العملية</Text>
              <Text selectable style={{ color: theme.color, writingDirection: "auto" }}>{item.fundingId}</Text>
              <Text style={{ color: theme.colorSecondary }}>وقت التسجيل (UTC)</Text>
              <Text selectable style={{ color: theme.color, writingDirection: "auto" }}>{item.postedAt}</Text>
              {item.reversesFundingId ? <>
                <Text style={{ color: theme.colorSecondary }}>معرّف التمويل الأصلي</Text>
                <Text selectable style={{ color: theme.color, writingDirection: "auto" }}>{item.reversesFundingId}</Text>
              </> : null}
            </View>
          ))}
          {history.history.hasMore ? <>
            <Pressable accessibilityRole="button" accessibilityState={{ busy: loadingMore, disabled: loadingMore }}
              disabled={loadingMore} testID={`${idPrefix}-more`} onPress={loadMore} style={action}>
              <Text style={{ color: theme.interactiveText }}>
                {loadingMore ? "جارٍ تحميل العمليات الأقدم…" : "عرض المزيد من العمليات"}
              </Text>
            </Pressable>
            {moreError ? <Text accessibilityLiveRegion="polite" style={{ color: theme.colorSecondary }}>
              تعذّر تحميل المزيد من العمليات. يمكنك إعادة المحاولة.
            </Text> : null}
          </> : null}
        </> : (
          <Text accessibilityLiveRegion="polite" style={{ color: theme.colorSecondary }}>
            {history?.kind === "unavailable" ? "تعذّر قراءة سجل المعاملات حاليًا." : "جارٍ التحقق من سجل المعاملات."}
          </Text>
        )}
      </View> : null}
      {balance?.kind === "signed-out" ? (
        <Link href={{ pathname: "/login", params: { returnTo: "/wallet" } }} style={{ color: theme.interactiveText }}>تسجيل الدخول إلى المحفظة</Link>
      ) : balance?.kind === "unavailable" ? (
        <Pressable accessibilityRole="button" onPress={refresh} style={action}>
          <Text style={{ color: theme.interactiveText }}>إعادة المحاولة</Text>
        </Pressable>
      ) : null}
      <Link href="/" style={{ color: theme.interactiveText }}>العودة للرئيسية</Link>
    </ScrollView>
  );
}
