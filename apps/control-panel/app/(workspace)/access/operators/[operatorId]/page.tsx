import { useParams } from "react-router";
import OperatorPermissionEditor from "../../../../../src/features/access/operator-permission-editor";

export default function Page() {
  const { operatorId = "" } = useParams<{ operatorId: string }>();
  return <OperatorPermissionEditor actorId={operatorId} />;
}
