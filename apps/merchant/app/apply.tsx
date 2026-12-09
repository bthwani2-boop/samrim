import { WebDocumentTitle } from "@bthwani/expo-experience/navigation";
import MerchantIdentityGate from "../src/features/access/identity-gate";

const pageTitle = "بثواني — الانضمام كتاجر";

export default function MerchantApplication() {
  return <><WebDocumentTitle title={pageTitle} /><MerchantIdentityGate mode="join" /></>;
}
