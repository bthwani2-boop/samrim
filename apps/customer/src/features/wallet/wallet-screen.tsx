import { bindRouteForeground } from "@bthwani/device-readiness/route-foreground";
import { useMobileAppearance } from "@bthwani/tamagui-config/appearance";
import { useFocusEffect } from "expo-router";
import { useCallback, useRef, useState } from "react";
import { AppState, Platform } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import WalletContent from "./wallet-content";
import { createWalletLifecycle, emptyWalletView } from "./wallet-lifecycle";
import { readNativeWallet, readNativeWalletTransactions } from "./wallet-read";

// Native visibility and owner transport only; presentation is shared with Web.
export default function WalletScreen() {
  const { theme } = useMobileAppearance();
  const [view, setView] = useState(emptyWalletView);
  const lifecycle = useRef<ReturnType<typeof createWalletLifecycle> | null>(null);
  useFocusEffect(useCallback(() => bindRouteForeground(Platform.OS, AppState, active => {
    const owner = createWalletLifecycle({
      active,
      readBalance: readNativeWallet,
      readHistory: readNativeWalletTransactions,
    }, next => { if (lifecycle.current === owner) setView(next); });
    lifecycle.current = owner;
    return {
      sync: owner.sync,
      hide: owner.hide,
      stop() {
        if (lifecycle.current === owner) {
          lifecycle.current = null;
          setView(emptyWalletView);
        }
        owner.stop();
      },
    };
  }), []));

  const owner = lifecycle.current;
  const displayed = owner?.visible(view) ?? emptyWalletView;
  return <SafeAreaView style={{ flex: 1, backgroundColor: theme.background }}>
    <WalletContent view={displayed} native refresh={() => owner?.refresh(displayed)} loadMore={() => owner?.loadMore(displayed)} />
  </SafeAreaView>;
}
