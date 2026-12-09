import { OperatorAlert } from "../../components/operator-ui";
import styles from "../operator-shell/operator-shell.module.css";

export const operatorIdentityUnavailableMessage =
  "تعذّر التحقق من الجلسة والصلاحيات لدى Identity. أعد تحميل الصفحة للمحاولة مجددًا.";

export default function OperatorWorkspaceGate({ hasWorkspace, identityUnavailable }: Readonly<{
  hasWorkspace: boolean;
  identityUnavailable?: boolean;
}>) {
  const description = identityUnavailable ? operatorIdentityUnavailableMessage : hasWorkspace
    ? "حسابك لا يملك الصلاحية الحالية لهذا القسم."
    : "تتطلب مساحة العمل جلسة مشغّل وصلاحية سارية.";
  return (
    <main className={styles.entryLayout} aria-labelledby="workspace-denied-title">
      <section className={styles.entryPanel}>
        <h1 id="workspace-denied-title">الوصول إلى هذه المساحة غير متاح</h1>
        <OperatorAlert type={identityUnavailable ? "error" : "warning"} title={identityUnavailable
          ? "تعذّر التحقق من الوصول" : hasWorkspace ? "صلاحية غير متاحة" : "تسجيل الدخول مطلوب"}
          description={description} />
        <p>
          <a className={styles.primaryLink} href={hasWorkspace ? "/workspace" : "/"}>
            {hasWorkspace ? "العودة إلى مساحة العمل" : "فتح صفحة دخول المشغّل"}
          </a>
        </p>
      </section>
    </main>
  );
}
