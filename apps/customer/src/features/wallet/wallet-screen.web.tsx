import { bindRouteForeground } from "@bthwani/device-readiness/route-foreground";
import { useMobileAppearance } from "@bthwani/tamagui-config/appearance";
import { useFocusEffect } from "expo-router";
import { useCallback, useRef, useState } from "react";
import { AppState, SafeAreaView } from "react-native";
import { readCustomerAdmission } from "../access/customer-session-transport";
import WalletContent from "./wallet-content";
import { createWalletLifecycle, emptyWalletView } from "./wallet-lifecycle";
import { readVerifiedWallet, readVerifiedWalletTransactions } from "./wallet-read.web";

// Browser visibility and same-origin owner transport only.
export default function WalletScreen() {
  const { theme } = useMobileAppearance();
  const [view, setView] = useState(emptyWalletView);
  const lifecycle = useRef<ReturnType<typeof createWalletLifecycle> | null>(null);
  useFocusEffect(useCallback(() => bindRouteForeground("web", AppState, active => {
    const owner = createWalletLifecycle({
      active,
      readBalance: (signal, actor) => readVerifiedWallet(readCustomerAdmission, signal, actor),
      readHistory: (signal, cursor, actor) => readVerifiedWalletTransactions(readCustomerAdmission, signal, cursor, actor),
    }, setView);
    lifecycle.current = owner;
    return {
      sync: () => owner.refresh(),
      hide: owner.hide,
      stop() {
        lifecycle.current = null;
        owner.stop();
      },
    };
  }), []));

  return <SafeAreaView style={{ flex: 1, backgroundColor: theme.background }}>
    <WalletContent view={view} native={false} refresh={() => lifecycle.current?.refresh()} loadMore={() => lifecycle.current?.loadMore()} />
  </SafeAreaView>;
}
