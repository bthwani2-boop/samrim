import { WebDocumentTitle } from "@bthwani/expo-experience/navigation";
import MerchantIdentityGate from "../src/features/access/identity-gate";

const pageTitle = "بثواني — التاجر";

export default function MerchantEntry() {
  return <><WebDocumentTitle title={pageTitle} /><MerchantIdentityGate /></>;
}
