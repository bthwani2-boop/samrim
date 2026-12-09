import { WebDocumentTitle } from "@bthwani/expo-experience/navigation";
import PublicStoresScreen from "../../src/features/stores/stores-screen";

const pageTitle = "بثواني — المتاجر";

export default function StoresRoute() {
  return <><WebDocumentTitle title={pageTitle} /><PublicStoresScreen /></>;
}
