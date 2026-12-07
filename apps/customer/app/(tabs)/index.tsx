import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import PublicStoresScreen from "../../src/features/stores/stores-screen";

const pageTitle = "بثواني — الرئيسية";

export default function CustomerHome() {
  return <><WebDocumentTitle title={pageTitle} description="استعرض المتاجر والعروض المنشورة عبر بثواني." /><PublicStoresScreen variant="home" /></>;
}
