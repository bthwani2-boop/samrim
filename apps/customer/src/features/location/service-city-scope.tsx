import { listPublicCities } from "@bthwani/dsh";
import { useMobileAppearance } from "@bthwani/expo-experience/appearance";
import { createRadioGroup } from "@bthwani/expo-experience/radio-group";
import { useLayoutEffect, useMemo, useRef } from "react";
import { ActivityIndicator, Platform, Pressable, Text, View } from "react-native";
import { createPublicPageAccess, retainsPublicContinuation } from "../access/public-page-access";
import { usePublicPage } from "../access/use-public-page-access";
import { serviceCityLabel } from "./service-city-label";

type Props = Readonly<{
  origin: string;
  currentCity: string;
  disabled?: boolean;
  onApply: (cityId: string) => void;
}>;

export default function ServiceCityScope({ origin, currentCity, onApply, disabled = false }: Props) {
  const { theme } = useMobileAppearance();
  const owner = useMemo(() => createPublicPageAccess<string>({
    first: signal => listPublicCities(origin, { signal }),
    next: (cursor, signal) => listPublicCities(origin, { cursor, signal }),
    key: id => id,
  }), [origin]);
  const directory = usePublicPage(owner);
  const view = { directory, currentCity, disabled, onApply };
  const committed = useRef<typeof view | null>(null);
  useLayoutEffect(() => {
    committed.current = view;
    return () => { committed.current = null; };
  });
  const canAct = () => committed.current === view && !view.disabled && owner.current(directory);
  const loading = directory.loading || directory.loadingMore;
  const buttonStyle = {
    minHeight: 44, justifyContent: "center" as const, paddingHorizontal: 12,
    borderRadius: 10, borderWidth: 1, borderColor: theme.borderColor,
  };

  const radio = createRadioGroup({ values: directory.items, selected: currentCity, disabled, web: Platform.OS === "web",
    canSelect: canAct, onSelect: onApply });

  return (
    <View style={{ gap: 8 }}>
      <View accessibilityRole="radiogroup" accessibilityLabel="المدينة"
        style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {directory.items.map(id => {
          const option = radio(id);
          const label = serviceCityLabel(id);
          return (
            <Pressable key={id} {...option} accessibilityLabel={label}
              style={{ ...buttonStyle, backgroundColor: option["aria-checked"] ? theme.actionSoft : "transparent" }}>
              <Text style={{ color: theme.interactiveText }}>{radio.label(id, label)}</Text>
            </Pressable>
          );
        })}
      </View>
      {loading ? <ActivityIndicator color={theme.interactiveText} accessibilityLabel="جارٍ تحميل المدن" /> : null}
      {directory.error ? (
        <Text accessibilityRole="alert" style={{ color: theme.dangerText }}>{retainsPublicContinuation(directory.error) ? "تعذّر تحميل المدن المتاحة." : "تغيّرت المدن المتاحة. حدّث القائمة."}</Text>
      ) : null}
      {!loading && !directory.error && directory.items.length === 0 ? (
        <Text style={{ color: theme.colorSecondary }}>لا توجد مدن متاحة للتسوّق حاليًا.</Text>
      ) : null}
      {!loading && (directory.error || directory.nextCursor) ? (
        <Pressable accessibilityRole="button" disabled={disabled}
          onPress={() => { if (canAct()) { if (directory.nextCursor) owner.more(directory); else owner.refresh(directory); } }}
          style={{ ...buttonStyle, alignSelf: "flex-end" }}>
          <Text style={{ color: theme.interactiveText }}>
            {directory.error ? "إعادة المحاولة" : "عرض المزيد من المدن"}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}
