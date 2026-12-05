import WorkspaceUnavailable from "../../../src/features/operator-shell/workspace-unavailable";

export default function Page() {
  return <WorkspaceUnavailable title="استوديو التصميم" description="إنشاء التصاميم ومراجعتها ونشرها غير متاح في هذا القسم." reason="not-enabled" />;
}
