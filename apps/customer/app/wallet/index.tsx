import { WebDocumentTitle } from "@bthwani/expo-experience/navigation";
import Screen from "../../src/features/wallet/wallet-screen";

const pageTitle = "بثواني — المحفظة";

export default function TitledRoute() {
  return <><WebDocumentTitle title={pageTitle} /><Screen /></>;
}
