import { WebDocumentTitle } from "@bthwani/expo-experience/navigation";
import MerchantIdentityGate from "../../src/features/access/identity-gate";

const pageTitle = "بثواني — المحفظة";
export default function MerchantRoute() {
  return <><WebDocumentTitle title={pageTitle} /><MerchantIdentityGate section="wallet" /></>;
}
