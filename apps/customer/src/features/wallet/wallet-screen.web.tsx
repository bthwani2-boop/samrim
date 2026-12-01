import { useMobileAppearance } from "@bthwani/tamagui-config/appearance";
import { useFocusEffect } from "expo-router";
import { useCallback, useRef, useState } from "react";
import { SafeAreaView } from "react-native";
import { readCustomerAdmission } from "../access/customer-session-transport";
import WalletContent from "./wallet-content";
import { createWalletLifecycle, emptyWalletView } from "./wallet-lifecycle";
import { readVerifiedWallet, readVerifiedWalletTransactions } from "./wallet-read.web";

// Browser visibility and same-origin owner transport only.
export default function WalletScreen() {
  const { theme } = useMobileAppearance();
  const [view, setView] = useState(emptyWalletView);
  const lifecycle = useRef<ReturnType<typeof createWalletLifecycle> | null>(null);
  useFocusEffect(useCallback(() => {
    const owner = createWalletLifecycle({
      active: () => document.visibilityState !== "hidden" && document.hasFocus(),
      readBalance: (signal, actor) => readVerifiedWallet(readCustomerAdmission, signal, actor),
      readHistory: (signal, cursor, actor) => readVerifiedWalletTransactions(readCustomerAdmission, signal, cursor, actor),
    }, setView);
    lifecycle.current = owner;
    const refreshVisible = () => owner.refresh();
    document.addEventListener("visibilitychange", refreshVisible);
    window.addEventListener("focus", refreshVisible);
    window.addEventListener("blur", owner.hide);
    owner.refresh();
    return () => {
      lifecycle.current = null;
      document.removeEventListener("visibilitychange", refreshVisible);
      window.removeEventListener("focus", refreshVisible);
      window.removeEventListener("blur", owner.hide);
      owner.stop();
    };
  }, []));

  return <SafeAreaView style={{ flex: 1, backgroundColor: theme.background }}>
    <WalletContent view={view} native={false} refresh={() => lifecycle.current?.refresh()} loadMore={() => lifecycle.current?.loadMore()} />
  </SafeAreaView>;
}
