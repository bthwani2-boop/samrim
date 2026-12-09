import { WebDocumentTitle } from "@bthwani/expo-experience/navigation";
import Screen from "../../src/features/addresses/addresses-screen";

const pageTitle = "بثواني — تفاصيل العنوان";

export default function TitledRoute() {
  return <><WebDocumentTitle title={pageTitle} /><Screen /></>;
}
