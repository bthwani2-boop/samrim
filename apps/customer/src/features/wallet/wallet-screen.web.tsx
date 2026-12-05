import { bindRouteForeground } from "@bthwani/device-readiness/route-foreground";
import { useMobileAppearance } from "@bthwani/tamagui-config/appearance";
import { useFocusEffect } from "expo-router";
import { useCallback, useRef, useState } from "react";
import { AppState, SafeAreaView } from "react-native";
import { readCustomerAdmission } from "../access/customer-session-transport";
import WalletContent from "./wallet-content";
import { createWalletLifecycle, emptyWalletView } from "./wallet-lifecycle";
import { readVerifiedWallet, readVerifiedWalletTransactions } from "./wallet-read.web";

// Browser visibility and owner-bound financial reads.
export default function WalletScreen() {
  const { theme } = useMobileAppearance();
  const [view, setView] = useState(emptyWalletView);
  const lifecycle = useRef<ReturnType<typeof createWalletLifecycle> | null>(null);
  useFocusEffect(useCallback(() => bindRouteForeground("web", AppState, active => {
    const owner = createWalletLifecycle({
      active,
      readBalance: (signal, actor, familyId) => readVerifiedWallet(readCustomerAdmission, signal, actor, familyId),
      readHistory: (signal, cursor, actor, familyId) => readVerifiedWalletTransactions(readCustomerAdmission, signal, cursor, actor, familyId),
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
    <WalletContent view={displayed} native={false} refresh={() => owner?.refresh(displayed)} loadMore={() => owner?.loadMore(displayed)} />
  </SafeAreaView>;
}
