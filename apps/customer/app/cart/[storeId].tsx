import { WebDocumentTitle } from "@bthwani/expo-experience/navigation";
import Screen from "../../src/features/cart/cart-screen";

const pageTitle = "بثواني — سلة المتجر";

export default function TitledRoute() {
  return <><WebDocumentTitle title={pageTitle} /><Screen /></>;
}
