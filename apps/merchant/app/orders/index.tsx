import { WebDocumentTitle } from "@bthwani/expo-experience/navigation";
import MerchantIdentityGate from "../../src/features/access/identity-gate";

const pageTitle = "بثواني — الطلبات";
export default function MerchantRoute() {
  return <><WebDocumentTitle title={pageTitle} /><MerchantIdentityGate section="orders" /></>;
}
