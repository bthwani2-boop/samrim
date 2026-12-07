import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import Screen from "../../src/features/checkout/checkout-screen";

const pageTitle = "بثواني — إتمام الطلب";

export default function TitledRoute() {
  return <><WebDocumentTitle title={pageTitle} /><Screen /></>;
}
