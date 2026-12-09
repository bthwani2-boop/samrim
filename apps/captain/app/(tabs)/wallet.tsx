import { WebDocumentTitle } from "@bthwani/expo-experience/navigation";
import CaptainWalletScreen from "../../src/features/wallet/wallet-screen";

const pageTitle = "بثواني — محفظة الكابتن";

export default function CaptainWalletRoute() {
  return (
    <>
      <WebDocumentTitle title={pageTitle} />
      <CaptainWalletScreen />
    </>
  );
}
