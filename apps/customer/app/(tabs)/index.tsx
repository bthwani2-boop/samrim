import { WebDocumentTitle } from "@bthwani/expo-experience/navigation";
import PublicStoresScreen from "../../src/features/stores/stores-screen";

const pageTitle = "بثواني — الرئيسية";

export default function CustomerHome() {
  return <><WebDocumentTitle title={pageTitle} description="استعرض المتاجر والعروض المنشورة عبر بثواني." /><PublicStoresScreen variant="home" /></>;
}
