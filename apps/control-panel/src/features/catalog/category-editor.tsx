"use client";

import { type CatalogCategory, type CatalogCategoryPage, prepareCatalogCategoryChange } from "@bthwani/dsh";
import type { BrowserIdentitySession } from "@bthwani/identity";
import { Alert, Button, Card, Checkbox, Input, Space, Typography } from "antd";
import { useMemo, useState } from "react";
import { categoryCommands, useCatalogCommand } from "./catalog-command";
import styles from "./published-offers.module.css";

export default function CategoryEditor({ page, session }: Readonly<{ session: BrowserIdentitySession; page: CatalogCategoryPage }>) {
  const { verticalId } = page;
  const [editing, setEditing] = useState<CatalogCategory | null>(null);
  const [id, setId] = useState("");
  const [parent, setParent] = useState("");
  const [name, setName] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [reason, setReason] = useState("");
  const commands = useMemo(() => categoryCommands(session, verticalId), [session, verticalId]);
  const { pending, ready, busy, needsRead, message, failure, locked, clearMessages, save: submit } = useCatalogCommand(commands);

  function select(item: CatalogCategory | null) {
    setEditing(item); setId(item?.id ?? ""); setParent(item?.parentId ?? "");
    setName(item?.name ?? ""); setEnabled(item?.active ?? true); setReason("");
    clearMessages();
  }

  const draft = prepareCatalogCategoryChange(id, { operationId: "category-draft", expectedVersion: editing?.version ?? 0,
    parentId: parent || null, name, active: enabled, reason });

  const save = () => submit(id, draft, receipt => `أكد DSH حفظ «${receipt.category.name}» بالإصدار ${receipt.category.version}. أعد قراءة التصنيفات قبل تعديل جديد.`);

  return <Card title="إدارة التصنيفات" size="small">
    <Space orientation="vertical" style={{ width: "100%" }}>
      <p>المجال التجاري: <bdi>{verticalId}</bdi>. إنشاء فرع يتطلب معرف الأب الموجود في المجال نفسه؛ لا يمكن نقل أب التصنيف بعد الإنشاء.</p>
      {!needsRead && !pending && <>
        <Button disabled={locked} onClick={() => select(null)}>تصنيف جديد</Button>
        <p role="status">عدد التصنيفات في الصفحة: {page.items.length}</p>
        {page.items.length === 0 ? <p>لا توجد تصنيفات في هذه الصفحة.</p> :
          <div className={styles.tableScroll}><table className={styles.table} aria-label="تصنيفات المجال">
            <thead><tr><th scope="col">التصنيف</th><th scope="col">المعرف</th><th scope="col">الأب</th><th scope="col">الحالة</th><th scope="col">الإصدار</th><th scope="col">الإجراء</th></tr></thead>
            <tbody>{page.items.map(item => <tr key={item.id}>
              <td>{item.name}</td><td><bdi>{item.id}</bdi></td>
              <td>{item.parentId ? <bdi>{item.parentId}</bdi> : "تصنيف رئيسي"}</td>
              <td>{item.active ? "مفعّل" : "غير مفعّل"}</td><td>{item.version}</td>
              <td><Button type="link" disabled={locked} onClick={() => select(item)}>تعديل {item.name}</Button></td>
            </tr>)}</tbody>
          </table></div>}
        <Typography.Title level={4}>{editing ? "تعديل التصنيف" : "إنشاء تصنيف"}</Typography.Title>
        <label htmlFor="category-id">معرف التصنيف<Input id="category-id" value={id} disabled={locked || editing !== null} onChange={event => setId(event.target.value)} maxLength={64} /></label>
        <label htmlFor="category-parent">معرف الأب (اختياري)<Input id="category-parent" value={parent} disabled={locked || editing !== null} onChange={event => setParent(event.target.value)} maxLength={64} /></label>
        <label htmlFor="category-name">اسم التصنيف<Input id="category-name" value={name} disabled={locked} onChange={event => setName(event.target.value)} /></label>
        <Checkbox checked={enabled} disabled={locked} onChange={event => setEnabled(event.target.checked)}>تصنيف مفعّل</Checkbox>
        <label htmlFor="category-reason">سبب التعديل<Input.TextArea id="category-reason" value={reason} disabled={locked} onChange={event => setReason(event.target.value)} rows={2} /></label>
        <Button type="primary" disabled={locked || !draft} onClick={() => void save()}>حفظ التصنيف لدى DSH</Button>
      </>}
      {pending && <>
        <Alert type="warning" title="عملية تصنيف تنتظر تأكيد المالك" />
        <Typography.Paragraph>{pending.change.name} — <bdi>{pending.id}</bdi> — {pending.change.active ? "مفعّل" : "غير مفعّل"}</Typography.Paragraph>
        <Typography.Paragraph>السبب: {pending.change.reason}</Typography.Paragraph>
        <Button disabled={!ready || busy} loading={busy} onClick={() => void save()}>إعادة نفس العملية للتحقق</Button>
      </>}
      {needsRead && <a href={`/catalog/categories?vertical=${verticalId}`}>إعادة قراءة التصنيفات</a>}
      {message && <Alert type="success" role="status" title={message} />}
      {failure && <Alert type="error" role="alert" title={failure} />}
    </Space>
  </Card>;
}
