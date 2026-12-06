import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import CaptainIdentityGate from "../src/features/access/identity-gate";

const pageTitle = "بثواني — الكابتن";

export default function CaptainEntryRoute() {
  return (
    <>
      <WebDocumentTitle title={pageTitle} />
      <CaptainIdentityGate />
    </>
  );
}
