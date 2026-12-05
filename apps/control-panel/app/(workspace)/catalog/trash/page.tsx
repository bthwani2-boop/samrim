import WorkspaceUnavailable from "../../../../src/features/operator-shell/workspace-unavailable";

export default function Page() {
  return <WorkspaceUnavailable title="العناصر المحذوفة" description="لم تُتح بعد مراجعة عناصر الكتالوج المحذوفة." reason="not-enabled" />;
}
