import WorkspaceUnavailable from "../../../../src/features/operator-shell/workspace-unavailable";

export default function Page() {
  return <WorkspaceUnavailable title="ملف العميل" description="البيانات الخاصة بالعملاء تتطلب نطاقًا واضحًا وصلاحيات قائمة على الدور." owner="Identity" />;
}
