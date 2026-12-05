import WorkspaceUnavailable from "../../../../src/features/operator-shell/workspace-unavailable";

export default function Page() {
  return <WorkspaceUnavailable title="طلب انضمام جديد" description="مراجعة طلبات الانضمام ومستنداتها غير متاحة في هذا القسم." reason="not-enabled" />;
}
