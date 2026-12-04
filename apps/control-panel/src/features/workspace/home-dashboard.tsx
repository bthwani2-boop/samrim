import { Alert, Button, Card, Tag } from "antd";
import type { ReactNode } from "react";
import { OperatorIcon, type OperatorIconName } from "../operator-shell/operator-icon";
import { type OperatorPermission, visibleWorkspaceEntries } from "../session/operator-permissions";
import styles from "./home-dashboard.module.css";

const jobs: Readonly<Record<string, { description: string; icon: OperatorIconName }>> = {
  "/operations": { description: "متابعة الطلبات ومراجعة حالاتها", icon: "operations" },
  "/captains": { description: "متابعة الكباتن وطلبات الانضمام", icon: "captain" },
  "/merchants": { description: "مراجعة التجار والمتاجر وحالة النشر", icon: "store" },
  "/catalog": { description: "استعراض المنتجات والفئات والعروض", icon: "catalog" },
  "/marketing": { description: "مراجعة المحتوى والتسويق", icon: "marketing" },
  "/studio": { description: "مساحة التصميم والنشر", icon: "studio" },
  "/customers": { description: "مراجعة بيانات العملاء المصرح بها", icon: "people" },
  "/finance": { description: "مراجعة الاتفاقيات والالتزامات المالية", icon: "finance" },
  "/hr": { description: "إدارة الموظفين ونطاق العمل", icon: "people" },
  "/access": { description: "مراجعة الوصول والصلاحيات", icon: "shield" },
  "/policies": { description: "إدارة السياسات حسب نطاقها", icon: "policy" },
};

export default function HomeDashboard({ grants, originalOperator = false, marketOverview }: Readonly<{
  grants: readonly OperatorPermission[];
  originalOperator?: boolean;
  marketOverview?: ReactNode;
}>) {
  const entries = visibleWorkspaceEntries(grants, originalOperator).filter(entry => entry.href !== "/workspace" && entry.href !== "/notifications");
  const priority = entries.filter(entry => ["/operations", "/captains", "/merchants", "/finance", "/policies"].includes(entry.href));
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
          <div className={styles.jobs}>
            {(priority.length ? priority : entries).map(entry => (
              <Card size="small" key={entry.href} className={styles.job ?? ""}>
                <div className={styles.jobContent}>
                  <span className={styles.jobIcon}><OperatorIcon name={jobs[entry.href]?.icon ?? "layers"} /></span>
                  <div>
                    <h3>{entry.label}</h3>
                    <p>{jobs[entry.href]?.description ?? "فتح مساحة العمل المصرح بها"}</p>
                  </div>
                </div>
                <Button href={entry.href} type="link" aria-label={"فتح " + entry.label} className={styles.action ?? ""}>فتح مساحة العمل</Button>
              </Card>
            ))}
          </div>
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
