import { Link } from "react-router";
import { OperatorAlert, OperatorButton, OperatorCard } from "../../components/operator-ui";
import styles from "./workspace-unavailable.module.css";

const status = {
  "not-enabled": { title: "البيانات والإجراءات غير مفعّلة", type: "info" },
  "access-unverified": { title: "لم تُثبت صلاحية الوصول", type: "warning" },
  "read-unavailable": { title: "تعذّر تحميل البيانات", type: "error" },
} as const;

export default function WorkspaceUnavailable({
  title,
  description,
  reason,
}: Readonly<{
  title: string;
  description: string;
  reason: keyof typeof status;
}>) {
  const state = status[reason];
  return (
    <main aria-labelledby="workspace-title" className={styles.workspace}>
      <h1 id="workspace-title">{title}</h1>
      <OperatorCard>
        <div className="op-stack">
          <OperatorAlert type={state.type} title={state.title} description={description} />
          <div className={`op-row ${styles.actions ?? ""}`}>
            {reason !== "not-enabled" && (
              <OperatorButton variant="primary" onClick={() => window.location.reload()}>
                إعادة المحاولة
              </OperatorButton>
            )}
            <Link className="op-btn" to="/workspace">
              العودة إلى مساحة العمل
            </Link>
          </div>
        </div>
      </OperatorCard>
    </main>
  );
}
