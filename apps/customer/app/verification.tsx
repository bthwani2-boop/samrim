import { WebDocumentTitle } from "@bthwani/expo-experience/navigation";
import Screen from "../src/features/access/identity-gate";

const pageTitle = "بثواني — التحقق من الحساب";

export default function TitledRoute() {
  return <><WebDocumentTitle title={pageTitle} /><Screen /></>;
}
