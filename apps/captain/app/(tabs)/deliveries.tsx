import { WebDocumentTitle } from "@bthwani/tamagui-config/navigation";
import CaptainCapabilityScreen from "../../src/components/captain-capability-screen";

const pageTitle = "بثواني — التوصيلات";

export default function CaptainDeliveriesRoute() {
  return (
    <>
      <WebDocumentTitle title={pageTitle} />
      <CaptainCapabilityScreen title="التوصيلات" message="ستظهر مهام التوصيل المسندة إليك عند تفعيل الخدمة." />
    </>
  );
}
