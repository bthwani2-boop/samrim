import { bindRouteForeground } from "@bthwani/device-readiness/route-foreground";
import { DshPublicError, getPublicStore, type PublicStore } from "@bthwani/dsh";
import { useMobileAppearance } from "@bthwani/expo-experience/appearance";
import { Link, useFocusEffect } from "expo-router";
import { useCallback, useRef, useState } from "react";
import { AppState, Platform, Pressable, Text, View } from "react-native";
import { customerOwnerConfiguration } from "../access/owner-configuration";
import { createFavoriteStoresTransport } from "./favorite-stores-transport";

import { createFavoriteStoresView, emptyFavoriteStoresView } from "./favorite-stores-view";

async function publicDetails(ids: readonly string[], signal: AbortSignal): Promise<PublicStore[]> {
  const origin = customerOwnerConfiguration.publicDshOrigin;
  const rows = await Promise.all(ids.map(async id => {
    try { return await getPublicStore(origin, id, signal); }
    catch (error) { if (error instanceof DshPublicError && error.status === 404) return null; throw error; }
  }));
  signal.throwIfAborted();
  return rows.filter((row): row is PublicStore => row !== null);
}

export default function FavoriteStores({ storeId }: Readonly<{ storeId?: string }>) {
  const { theme } = useMobileAppearance();
  const [state, setState] = useState(emptyFavoriteStoresView);
  const lifecycle = useRef<ReturnType<typeof createFavoriteStoresView> | null>(null);

  useFocusEffect(useCallback(() => bindRouteForeground(Platform.OS, AppState, active => {
    const { readFavoriteStore, readFavoriteStores, verifyFavoriteSession, writeFavoriteStore } = createFavoriteStoresTransport();
    const owner = createFavoriteStoresView({
      storeId, active,
      readDetail: readFavoriteStore,
      readPage: readFavoriteStores,
      readPublic: publicDetails,
      verify: verifyFavoriteSession,
      write: writeFavoriteStore,
    }, setState);
    lifecycle.current = owner;
    return {
      sync: owner.sync,
      hide: owner.hide,
      stop() {
        lifecycle.current = null;
        owner.stop();
      },
    };
  }), [storeId]));

  const { view, busy, message } = state;
  const visible = view !== null && lifecycle.current?.isCurrent(view) &&
    (view.kind === "detail" ? view.storeId === storeId : storeId === undefined) ? view : null;
  const reload = () => lifecycle.current?.refresh();
  const button = { minHeight: 44, borderWidth: 1, borderColor: theme.borderColor, borderRadius: 10, padding: 12, justifyContent: "center" as const };
  return <View testID={storeId ? "favorite-store-action" : "favorite-store-list"} style={{ gap: 8 }}>
    {storeId === undefined ? <Text accessibilityRole="header" style={{ color: theme.color, fontWeight: "700" }}>المتاجر المفضلة</Text> : null}
    {visible?.kind === "detail" ? <Pressable accessibilityRole="button" accessibilityState={{ disabled: busy, selected: visible.favorite }}
      accessibilityLabel={visible.favorite ? "إزالة المتجر من المفضلة" : "إضافة المتجر إلى المفضلة"} disabled={busy} onPress={() => void lifecycle.current?.change(visible, visible.storeId, !visible.favorite)} style={button}>
      <Text style={{ color: theme.interactiveText }}>{busy ? "جارٍ التحقق…" : visible.favorite ? "إزالة من المفضلة" : "إضافة إلى المفضلة"}</Text>
    </Pressable> : null}
    {visible?.kind === "list" ? <>
      {!visible.items.length && !visible.next ? <Text style={{ color: theme.colorSecondary }}>لا توجد متاجر مفضلة متاحة.</Text> : null}
      {visible.items.map(item => <View key={item.id} style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Link href={{ pathname: "/storefront/[storeId]", params: { storeId: item.id } }} asChild>
          <Pressable accessibilityRole="link" style={{ ...button, flex: 1 }}><Text style={{ color: theme.color }}>{item.name}</Text></Pressable>
        </Link>
        <Pressable accessibilityRole="button" accessibilityLabel={"إزالة " + item.name + " من المفضلة"} disabled={busy}
          onPress={() => void lifecycle.current?.change(visible, item.id, false)} style={button}>
          <Text style={{ color: theme.interactiveText }}>إزالة</Text>
        </Pressable>
      </View>)}
      {visible.next ? <Pressable accessibilityRole="button" accessibilityLabel="عرض المزيد" disabled={busy} onPress={() => void lifecycle.current?.more(visible)} style={button}>
        <Text style={{ color: theme.interactiveText }}>عرض المزيد</Text>
      </Pressable> : null}
    </> : null}
    {message ? <><Text accessibilityRole="alert" style={{ color: theme.warningText }}>{message}</Text>
      <Pressable accessibilityRole="button" onPress={reload} style={button}><Text style={{ color: theme.interactiveText }}>إعادة التحقق من المفضلة</Text></Pressable></> : null}
    {!visible && !message ? <Text style={{ color: theme.colorSecondary }}>جارٍ التحقق من المفضلة…</Text> : null}
  </View>;
}
