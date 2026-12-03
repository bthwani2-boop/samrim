import CapabilityUnavailableScreen from "../../components/capability-unavailable-screen";
import type { OrderTarget } from "./order-view";

// Do not create a browser BFF or expose a native bearer to Web.
// The direct browser owner session/transport must be established first.
export default function OrderScreen({ target }: Readonly<{ target: OrderTarget }>) {
  const title = target.kind === "list" ? "طلباتي" : "تفاصيل الطلب";
  return <CapabilityUnavailableScreen title={title} message="لا يمكن التحقق من الطلبات عبر اتصال الويب الآمن بالخدمة المختصة حاليًا." />;
}
