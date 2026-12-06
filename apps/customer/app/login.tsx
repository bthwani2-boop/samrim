import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import Screen from "../src/features/access/identity-gate";

const pageTitle = "بثواني — تسجيل الدخول";

export default function TitledRoute() {
  return <><WebDocumentTitle title={pageTitle} /><Screen /></>;
}
