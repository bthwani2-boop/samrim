import type { ReactNode } from "react";
import { Link } from "react-router";
import { OperatorAlert, OperatorCard } from "../../components/operator-ui";
import styles from "../operator-shell/operator-shell.module.css";

export default function StoresWorkspace({
  title = "التجار والمتاجر",
  marketOverview,
}: Readonly<{
  title?: string;
  marketOverview?: ReactNode;
}>) {
  return (
    <main aria-labelledby="stores-workspace-heading" style={{ width: "100%", minWidth: 0, paddingBlock: 16 }}>
      <div className="op-stack op-stack--lg">
        <header>
          <h1 id="stores-workspace-heading">{title}</h1>
          <p style={{ color: "var(--color-secondary)", margin: 0 }}>مراجعة تجهيز المتاجر وحالة عرضها للعملاء.</p>
        </header>
        <OperatorCard size="small" title="إدارة المتاجر">
          <ul className={styles.sectionGrid}>
            <li>
              <Link className={styles.sectionCard} to="/merchants/joining">
                <strong>مراجعة المتاجر غير المنشورة</strong>
                <span>التجهيز والنواقص حسب المدينة وطريقة عمل المتجر.</span>
              </Link>
            </li>
            <li>
              <Link className={styles.sectionCard} to="/merchants/public-stores">
                <strong>المتاجر المعروضة للعملاء</strong>
                <span>المتاجر المنشورة وحالة توفرها.</span>
              </Link>
            </li>
          </ul>
        </OperatorCard>
        {marketOverview && <OperatorCard size="small">{marketOverview}</OperatorCard>}
        <OperatorAlert
          type="info"
          title="المراجعة الحالية للقراءة فقط"
          description="إنشاء حساب تاجر وتفويض المتاجر وتعديل النشر غير متاحة حاليًا. حساب التاجر منفصل عن المتجر."
        />
      </div>
    </main>
  );
}
