import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import Screen from "../src/features/checkout/multi-store-checkout-screen";

const pageTitle = "بثواني — إتمام الطلب متعدد المتاجر";

export default function TitledRoute() {
  return <><WebDocumentTitle title={pageTitle} /><Screen /></>;
}
