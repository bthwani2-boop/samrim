import WorkspaceUnavailable from "../../../../src/features/operator-shell/workspace-unavailable";

export default function Page() {
  return <WorkspaceUnavailable title="استيراد الكتالوج" description="لم تُتح بعد وظيفة استيراد الكتالوج ومعاينة أخطائه." reason="not-enabled" />;
}
