import type { ReactNode } from "react";
import styles from "../operator-shell/operator-shell.module.css";

export default function OrdersWorkspace({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <main className={styles.workspace} aria-labelledby="operations-heading">
      <h1 id="operations-heading">العمليات والطلبات</h1>
      {children}
      <ul className={styles.sectionGrid}>
        <li>
          <a className={styles.sectionCard} href="/operations/store-availability">
            <strong>جدول وإتاحة متجر</strong>
            <span>التحقق من ساعات التشغيل والإيقاف المؤقت ووقت التجهيز عبر DSH.</span>
          </a>
        </li>
      </ul>
      <section aria-label="قدرات غير مفعلة">
        <h2>الطلبات والتوزيع</h2>
        <p>إدارة الطلبات والإسناد والاستثناءات تتطلب ربطًا مثبتًا بعقود DSH
          والصلاحيات وحالات الطلب الحقيقية؛ لن تظهر بيانات تشغيل أو أوامر صورية.</p>
      </section>
    </main>
  );
}
