import { Alert, Button, Card, Tag } from "antd";
import type { ReactNode } from "react";
import { OperatorIcon, workspaceEntryIcons } from "../operator-shell/operator-icon";
import { type OperatorPermission, visibleWorkspaceEntries } from "../session/operator-permissions";
import styles from "./home-dashboard.module.css";

const descriptions: Readonly<Record<string, string>> = {
  "/operations": "متابعة الطلبات ومراجعة حالاتها",
  "/captains": "متابعة الكباتن وطلبات الانضمام",
  "/merchants": "مراجعة التجار والمتاجر وحالة النشر",
  "/catalog": "استعراض المنتجات والفئات والعروض",
  "/marketing": "مراجعة المحتوى والتسويق",
  "/studio": "مساحة التصميم والنشر",
  "/customers": "مراجعة بيانات العملاء المصرح بها",
  "/finance": "مراجعة الاتفاقيات والالتزامات المالية",
  "/hr": "إدارة الموظفين ونطاق العمل",
  "/access": "مراجعة الوصول والصلاحيات",
  "/policies": "إدارة السياسات حسب نطاقها",
};

export default function HomeDashboard({ grants, originalOperator = false, marketOverview }: Readonly<{
  grants: readonly OperatorPermission[];
  originalOperator?: boolean;
  marketOverview?: ReactNode;
}>) {
  const entries = visibleWorkspaceEntries(grants, originalOperator).filter(entry => entry.href !== "/workspace" && entry.href !== "/notifications");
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

      {entries.length === 0 ? <Alert showIcon type="warning" title="لا توجد مساحات عمل مصرح بها حاليًا."
        description="راجع مسؤول الصلاحيات إذا كنت تتوقع الوصول إلى مهام أخرى." /> : <>
        <section aria-labelledby="attention-title">
          <div className={styles.sectionHeading}>
            <h2 id="attention-title">الأعمال اليومية</h2>
            <Tag>حسب صلاحياتك</Tag>
          </div>
          <Card size="small">
            <ul className={styles.jobs}>
              {orderedEntries.map(entry => (
                <li key={entry.href}>
                  <a href={entry.href} className={styles.job}>
                    <span className={styles.jobIcon}><OperatorIcon name={workspaceEntryIcons[entry.href] ?? "layers"} /></span>
                    <span className={styles.jobContent}>
                      <strong>{entry.label}</strong>
                      <span>{descriptions[entry.href] ?? "فتح مساحة العمل المصرح بها"}</span>
                    </span>
                  </a>
                </li>
              ))}
            </ul>
          </Card>
        </section>
        <div className={styles.overview}>
          {marketOverview && <Card className={styles.market ?? ""} size="small">{marketOverview}</Card>}
          <Card size="small" title="نطاق المعلومات">
            <Alert showIcon type="info" title="المؤشرات التشغيلية الكاملة غير متاحة هنا"
              description="لا تُعرض أعداد الطلبات أو الأرصدة أو الإيرادات دون قراءة مؤكدة من مصدرها." />
            <p className={styles.note}>يمكنك الانتقال إلى مساحات العمل لمراجعة المعلومات والإجراءات المتاحة لدورك.</p>
            <Button href="/health">حالة الواجهة</Button>
          </Card>
        </div>
      </>}
    </main>
  );
}
