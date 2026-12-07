"use client";

import { Alert, Button, Card, Space, Typography } from "antd";
import styles from "./workspace-unavailable.module.css";

const status = {
  "not-enabled": { title: "البيانات والإجراءات غير مفعّلة", type: "info" },
  "access-unverified": { title: "لم تُثبت صلاحية الوصول", type: "warning" },
  "read-unavailable": { title: "تعذّر تحميل البيانات", type: "error" },
} as const;

export default function WorkspaceUnavailable({ title, description, reason }: Readonly<{
  title: string;
  description: string;
  reason: keyof typeof status;
}>) {
  const state = status[reason];
  return (
    <main aria-labelledby="workspace-title" className={styles.workspace}>
      <Typography.Title id="workspace-title" level={1}>{title}</Typography.Title>
      <Card>
        <Alert showIcon type={state.type} title={state.title} description={description} />
        <Space wrap className={styles.actions ?? ""}>
          {reason !== "not-enabled" && (
            <Button type="primary" onClick={() => window.location.reload()}>إعادة المحاولة</Button>
          )}
          <Button href="/workspace">العودة إلى مساحة العمل</Button>
        </Space>
      </Card>
    </main>
  );
}
