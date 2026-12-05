import WorkspaceUnavailable from "../../../../src/features/operator-shell/workspace-unavailable";

export default function Page() {
  return <WorkspaceUnavailable title="ملف العميل" description="عرض بيانات العملاء الخاصة غير متاح في هذا القسم." reason="not-enabled" />;
}
