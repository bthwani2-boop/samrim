import WorkspaceUnavailable from "../../../../src/features/operator-shell/workspace-unavailable";

export default function Page() {
  return <WorkspaceUnavailable title="طلبات سحب العملاء" description="عرض طلبات سحب العملاء غير متاح في هذا القسم." reason="not-enabled" />;
}
