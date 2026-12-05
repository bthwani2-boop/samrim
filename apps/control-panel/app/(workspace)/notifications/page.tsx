import WorkspaceUnavailable from "../../../src/features/operator-shell/workspace-unavailable";

export default function Page() {
  return <WorkspaceUnavailable title="الإشعارات" description="عرض الإشعارات غير متاح في هذا القسم." reason="not-enabled" />;
}
