import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import Screen from "../../../src/features/account/account-screen";

const pageTitle = "بثواني — حسابي";

export default function TitledRoute() {
  return <><WebDocumentTitle title={pageTitle} /><Screen /></>;
}
