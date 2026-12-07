"use client";

import { type CatalogVertical, type CatalogVerticalPage, prepareCatalogVerticalChange } from "@bthwani/dsh";
import type { BrowserIdentitySession } from "@bthwani/identity";
import { Alert, Button, Card, Checkbox, Input, Space, Typography } from "antd";
import Link from "next/link";
import { useMemo, useState } from "react";
import { useCatalogCommand, verticalCommands } from "./catalog-command";
import styles from "./published-offers.module.css";

export default function VerticalEditor({ page, session }: Readonly<{ session: BrowserIdentitySession; page: CatalogVerticalPage }>) {

  const [editing, setEditing] = useState<CatalogVertical | null>(null);
  const [id, setId] = useState("");
  const [enabled, setEnabled] = useState(false);
  const [reason, setReason] = useState("");
  const commands = useMemo(() => verticalCommands(session), [session]);
  const { pending, ready, busy, needsRead, message, failure, locked, clearMessages, save: submit } = useCatalogCommand(commands);

  function select(item: CatalogVertical | null) {
    setEditing(item); setId(item?.id ?? ""); setEnabled(item?.active ?? false);
    setReason(""); clearMessages();
  }

  const draft = prepareCatalogVerticalChange(id, { operationId: "vertical-draft", expectedVersion: editing?.version ?? 0,
    active: enabled, reason });

  const save = () => submit(id, draft, receipt => `أكد DSH حفظ المجال «${receipt.vertical.id}» بالإصدار ${receipt.vertical.version}. أعد قراءة السجل قبل تعديل جديد.`);

  return <Card title="إدارة المجالات التجارية" size="small">
    <Space orientation="vertical" style={{ width: "100%" }}>
      <p>التعطيل يوقف الأهلية المستقبلية دون حذف المتاجر أو التصنيفات أو تعديل الاتفاقيات المالية.</p>
      {!needsRead && !pending && <>
        <Button disabled={locked} onClick={() => select(null)}>مجال جديد</Button>
        <p role="status">عدد المجالات في الصفحة: {page.items.length}</p>
        {page.items.length === 0 ? <p>لا توجد مجالات في هذه الصفحة.</p> :
          <div className={styles.tableScroll}><table className={styles.table} aria-label="سجل المجالات التجارية">
            <thead><tr><th scope="col">المعرف</th><th scope="col">الحالة</th><th scope="col">الإصدار</th><th scope="col">الإجراء</th></tr></thead>
            <tbody>{page.items.map(item => <tr key={item.id}>
              <td><Link prefetch={false} href={`/catalog/categories?vertical=${item.id}`}><bdi>{item.id}</bdi></Link></td>
              <td>{item.active ? "مفعّل" : "غير مفعّل"}</td><td>{item.version}</td>
              <td><Button type="link" disabled={locked} onClick={() => select(item)}>تعديل {item.id}</Button></td>
            </tr>)}</tbody>
          </table></div>}
        <Typography.Title level={4}>{editing ? "تعديل المجال" : "إنشاء مجال تجاري"}</Typography.Title>
        <label htmlFor="vertical-id">معرف المجال<Input id="vertical-id" value={id} disabled={locked || editing !== null} onChange={event => setId(event.target.value)} maxLength={64} /></label>
        <Checkbox checked={enabled} disabled={locked} onChange={event => setEnabled(event.target.checked)}>مجال مفعّل</Checkbox>
        <label htmlFor="vertical-reason">سبب التعديل<Input.TextArea id="vertical-reason" value={reason} disabled={locked} onChange={event => setReason(event.target.value)} rows={2} /></label>
        <Button type="primary" disabled={locked || !draft} onClick={() => void save()}>حفظ المجال لدى DSH</Button>
      </>}
      {pending && <>
        <Alert type="warning" title="عملية مجال تجاري تنتظر تأكيد المالك" />
        <Typography.Paragraph><bdi>{pending.id}</bdi> — {pending.change.active ? "مفعّل" : "غير مفعّل"}</Typography.Paragraph>
        <Typography.Paragraph>السبب: {pending.change.reason}</Typography.Paragraph>
        <Button disabled={!ready || busy} loading={busy} onClick={() => void save()}>إعادة نفس العملية للتحقق</Button>
      </>}
      {needsRead && <a href="/catalog/categories">إعادة قراءة المجالات</a>}
      {message && <Alert type="success" role="status" title={message} />}
      {failure && <Alert type="error" role="alert" title={failure} />}
    </Space>
  </Card>;
}
