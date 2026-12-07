import { publicIdInputPattern } from "@bthwani/dsh";
import styles from "../../../src/features/operator-shell/operator-shell.module.css";

export default function Page() {
  return (
    <main className={styles.workspace} aria-labelledby="finance-heading">
      <h1 id="finance-heading">المالية</h1>
      <p>مراجعة الشروط المالية المسجلة لدى WLT من خلال معرّف المتجر.</p>
      <section aria-labelledby="finance-agreements">
        <h2 id="finance-agreements">اتفاقيات المتاجر</h2>
        <p>اطّلع على أحدث مقترح للعمولة أو الاشتراك وحالة المراجعة. لا تعني القراءة اعتماد الاتفاقية أو تفعيل التحصيل.</p>
        <form action="/finance/merchant-store-commissions" method="get" style={{ display: "flex", gap: "0.75rem", flexWrap: "wrap", alignItems: "end", marginBlock: "1rem" }}>
          <label style={{ display: "grid", gap: "0.25rem", flex: "1 1 15rem" }}>
            معرّف المتجر
            <input name="storeId" required maxLength={64} pattern={publicIdInputPattern} style={{ minHeight: 44, width: "100%" }} />
          </label>
          <button type="submit" style={{ minHeight: 44, paddingInline: "1rem", cursor: "pointer" }}>مراجعة الاتفاقية</button>
        </form>
      </section>
      <section aria-labelledby="finance-pending">
        <h2 id="finance-pending">قدرات لم تُفعّل بعد</h2>
        <p>ذمم العمولات، التسويات، الأرصدة والعمليات المالية تتطلب عقودًا وتشغيلًا مثبتين لدى WLT. لا تُعرض لها أرقام أو إجراءات غير مؤكدة.</p>
      </section>
    </main>
  );
}
