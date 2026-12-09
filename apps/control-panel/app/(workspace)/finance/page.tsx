import { publicIdInputPattern } from "@bthwani/dsh";
import styles from "../../../src/features/operator-shell/operator-shell.module.css";

export default function Page() {
  return (
    <main className={styles.workspace} aria-labelledby="finance-heading">
      <h1 id="finance-heading">المالية</h1>
      <p>إدارة الاتفاقيات التجارية وذمم العمولات ووجهات الاستلام المعتمدة عبر المالك المالي WLT.</p>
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
      <section aria-labelledby="finance-receivables">
        <h2 id="finance-receivables">ذمم عمولات التجار والتوريد</h2>
        <p>قراءة ملخص ذمم العمولات المستحقة والمورّدة والقائمة لكل متجر وتسجيل التوريدات الموثّقة لدى WLT.</p>
        <form action="/finance/merchant-commission-receivables" method="get" style={{ display: "flex", gap: "0.75rem", flexWrap: "wrap", alignItems: "end", marginBlock: "1rem" }}>
          <label style={{ display: "grid", gap: "0.25rem", flex: "1 1 15rem" }}>
            معرّف المتجر
            <input name="storeId" required maxLength={64} pattern={publicIdInputPattern} style={{ minHeight: 44, width: "100%" }} />
          </label>
          <button type="submit" style={{ minHeight: 44, paddingInline: "1rem", cursor: "pointer" }}>مراجعة الذمم</button>
        </form>
      </section>
      <section aria-labelledby="finance-destinations">
        <h2 id="finance-destinations">وجهات الاستلام المعتمدة للمستفيدين</h2>
        <p>مراجعة وتوثيق أو إلغاء وجهات التحويل الخارجية المعتمدة للتجار والكباتن لدى WLT.</p>
        <form action="/finance/beneficiary-destinations" method="get" style={{ display: "flex", gap: "0.75rem", flexWrap: "wrap", alignItems: "end", marginBlock: "1rem" }}>
          <label style={{ display: "grid", gap: "0.25rem", minWidth: "10rem" }}>
            دور المستفيد
            <select name="role" defaultValue="captain" style={{ minHeight: 44 }}>
              <option value="captain">كابتن (captain)</option>
              <option value="merchant">تاجر (merchant)</option>
            </select>
          </label>
          <label style={{ display: "grid", gap: "0.25rem", flex: "1 1 15rem" }}>
            معرّف المستفيد
            <input name="actorId" required maxLength={128} style={{ minHeight: 44, width: "100%" }} />
          </label>
          <button type="submit" style={{ minHeight: 44, paddingInline: "1rem", cursor: "pointer" }}>مراجعة الوجهة</button>
        </form>
      </section>
      <section aria-labelledby="finance-withdrawals-refunds">
        <h2 id="finance-withdrawals-refunds">السحب اليدوي الاستثنائي وتعويضات الاسترداد</h2>
        <p>إدارة مراحل السحب اليدوي الاستثنائي للعملاء وتعويضات إزالة الأصناف الموثّقة لدى WLT.</p>
        <p><a href="/finance/withdrawals-and-refunds">فتح شاشة السحب اليدوي وتعويضات الاسترداد</a></p>
      </section>
    </main>
  );
}
