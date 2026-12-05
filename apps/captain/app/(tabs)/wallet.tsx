import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import type { Metadata } from "expo-router/server";
import CaptainWalletScreen from "../../src/features/wallet/wallet-screen";

const pageTitle = "بثواني — محفظة الكابتن";

export function generateMetadata(): Metadata {
  return { title: pageTitle };
}

export default function CaptainWalletRoute() {
  return (
    <>
      <WebDocumentTitle title={pageTitle} />
      <CaptainWalletScreen />
    </>
  );
}
