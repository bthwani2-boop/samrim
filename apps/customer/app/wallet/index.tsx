import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import Screen from "../../src/features/wallet/wallet-screen";

const pageTitle = "بثواني — المحفظة";

export default function TitledRoute() {
  return <><WebDocumentTitle title={pageTitle} /><Screen /></>;
}
