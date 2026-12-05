import WorkspaceUnavailable from "../../../../src/features/operator-shell/workspace-unavailable";

export default function Page() {
  return <WorkspaceUnavailable title="مراجعة طلب الانضمام" description="مراجعة طلبات الانضمام ومستنداتها غير متاحة في هذا القسم." reason="not-enabled" />;
}
