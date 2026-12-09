import type { IdentityOperatorPermission } from "@bthwani/identity";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { OperatorAlert, OperatorCard, OperatorTag } from "../../components/operator-ui";
import { visibleWorkspaceEntries } from "../navigation/workspace-registry";
import { OperatorIcon, workspaceEntryIcons } from "../operator-shell/operator-icon";
import styles from "./home-dashboard.module.css";

const descriptions: Readonly<Record<string, string>> = {
  "/operations": "متابعة الطلبات ومراجعة حالاتها",
  "/captains": "متابعة الكباتن وطلبات الانضمام",
  "/merchants": "مراجعة التجار والمتاجر وحالة النشر",
  "/catalog": "استعراض المنتجات والفئات والعروض",
  "/marketing": "استعراض منشورات السوق",
  "/finance": "مراجعة الاتفاقيات والالتزامات المالية",
  "/hr": "إدارة الموظفين ونطاق العمل",
  "/access": "مراجعة الوصول والصلاحيات",
  "/policies": "إدارة السياسات حسب نطاقها",
};

export default function HomeDashboard({ grants, originalOperator = false, marketOverview }: Readonly<{
  grants: readonly IdentityOperatorPermission[];
  originalOperator?: boolean;
  marketOverview?: ReactNode;
}>) {
  const entries = visibleWorkspaceEntries(grants, originalOperator).filter(entry => entry.href !== "/workspace");
  const priority = entries.filter(entry => ["/operations", "/captains", "/merchants", "/finance", "/policies"].includes(entry.href));
  const orderedEntries = [...priority, ...entries.filter(entry => !priority.includes(entry))];
  const date = new Intl.DateTimeFormat("ar-YE", {
    timeZone: "Asia/Aden", weekday: "long", day: "numeric", month: "long", year: "numeric",
  }).format(new Date());

  return (
    <main className={styles.dashboard} aria-labelledby="operator-home-title">
      <header className={styles.intro}>
        <div>
          <h1 id="operator-home-title">مرحبًا بك في لوحة تحكم بثواني</h1>
          <p>تابع السوق المنشور وانتقل إلى الأعمال التي تحتاج إلى مراجعتها.</p>
        </div>
        <span className={styles.date}><OperatorIcon name="clock" />{date}</span>
      </header>

      {entries.length === 0 ? <OperatorAlert type="warning" title="لا توجد مساحات عمل مصرح بها حاليًا."
        description="راجع مسؤول الصلاحيات إذا كنت تتوقع الوصول إلى مهام أخرى." /> : <>
        <section aria-labelledby="attention-title">
          <div className={styles.sectionHeading}>
            <h2 id="attention-title">الأعمال اليومية</h2>
            <OperatorTag>حسب صلاحياتك</OperatorTag>
          </div>
          <OperatorCard size="small">
            <ul className={styles.jobs}>
              {orderedEntries.map(entry => (
                <li key={entry.href}>
                  <Link to={entry.href} className={styles.job}>
                    <span className={styles.jobIcon}><OperatorIcon name={workspaceEntryIcons[entry.href] ?? "layers"} /></span>
                    <span className={styles.jobContent}>
                      <strong>{entry.label}</strong>
                      <span>{descriptions[entry.href] ?? "فتح مساحة العمل المصرح بها"}</span>
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          </OperatorCard>
        </section>
        <div className={styles.overview}>
          {marketOverview && <OperatorCard className={styles.market ?? ""} size="small">{marketOverview}</OperatorCard>}
          <OperatorCard size="small" title="نطاق المعلومات">
            <OperatorAlert type="info" title="المؤشرات التشغيلية الكاملة غير متاحة هنا"
              description="لا تُعرض أعداد الطلبات أو الأرصدة أو الإيرادات دون قراءة مؤكدة من مصدرها." />
            <p className={styles.note}>يمكنك الانتقال إلى مساحات العمل لمراجعة المعلومات والإجراءات المتاحة لدورك.</p>
          </OperatorCard>
        </div>
      </>}
    </main>
  );
}
