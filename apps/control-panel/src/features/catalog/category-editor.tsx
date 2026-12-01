"use client";

import { type CatalogCategory, type CatalogCategoryPage, prepareCatalogCategoryChange } from "@bthwani/dsh";
import { Alert, Button, Card, Checkbox, Input, Space, Typography } from "antd";
import { useEffect, useRef, useState } from "react";
import { type CategoryAttempt, clearCategoryAttempt, readCategoryAttempt, reconcileCategory, retainCategoryAttempt } from "./category-command";
import styles from "./published-offers.module.css";

export default function CategoryEditor({ page }: Readonly<{ page: CatalogCategoryPage }>) {
  const { actorId, verticalId } = page;
  const [editing, setEditing] = useState<CatalogCategory | null>(null);
  const [id, setId] = useState("");
  const [parent, setParent] = useState("");
  const [name, setName] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [reason, setReason] = useState("");
  const [pending, setPending] = useState<CategoryAttempt | null>(null);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [needsRead, setNeedsRead] = useState(false);
  const [message, setMessage] = useState("");
  const [failure, setFailure] = useState("");
  const active = useRef<AbortController | null>(null);
  useEffect(() => {
    try {
      setPending(readCategoryAttempt(window.sessionStorage, actorId, verticalId));
      setReady(true);
    } catch {
      setFailure("تعذر استرداد العملية السابقة؛ لن يتم إرسال أمر جديد.");
    }
    return () => { active.current?.abort(); active.current = null; };
  }, [actorId, verticalId]);

  function select(item: CatalogCategory | null) {
    setEditing(item); setId(item?.id ?? ""); setParent(item?.parentId ?? "");
    setName(item?.name ?? ""); setEnabled(item?.active ?? true); setReason("");
    setMessage(""); setFailure("");
  }

  const locked = !ready || busy || pending !== null || needsRead;
  const draft = prepareCatalogCategoryChange(id, { operationId: "category-draft", expectedVersion: editing?.version ?? 0,
    parentId: parent || null, name, active: enabled, reason });

  async function save() {
    if (!ready || active.current || needsRead || (!pending && !draft)) return;
    const recovering = pending !== null;
    let attempt: CategoryAttempt;
    try {
      const command = pending ?? (draft ? { id, change: { ...draft, operationId: crypto.randomUUID() } } : null);
      if (!command) return;
      attempt = retainCategoryAttempt(window.sessionStorage, actorId, verticalId, command);
    } catch {
      setFailure("تعذر حفظ هوية العملية؛ لم يُرسل أمر جديد.");
      return;
    }
    const controller = new AbortController();
    active.current = controller;
    setBusy(true); setPending(attempt); setMessage(""); setFailure("");
    const current = () => active.current === controller && !controller.signal.aborted;
    try {
      const result = await reconcileCategory(actorId, verticalId, attempt, controller.signal);
      if (!current()) return;
      if (result.status === "confirmed") {
        clearCategoryAttempt(window.sessionStorage, actorId, verticalId, attempt);
        setPending(null); setNeedsRead(true);
        setMessage(`أكد DSH حفظ «${result.receipt.category.name}» بالإصدار ${result.receipt.category.version}. أعد قراءة التصنيفات قبل تعديل جديد.`);
      } else if (!recovering && result.status !== "unknown") {
        clearCategoryAttempt(window.sessionStorage, actorId, verticalId, attempt);
        setPending(null); setNeedsRead(true);
        setFailure(result.status === "denied" ? "لم تُثبت صلاحية التعديل." : "رفض DSH العملية أو تغيّر الإصدار؛ أعد القراءة.");
      } else {
        setFailure("لم تتأكد العملية السابقة. احتفظ بالأمر الأصلي وأعد إرساله دون تغيير.");
      }
    } catch {
      if (current()) setFailure("تعذرت المصالحة؛ احتفظ بالأمر الأصلي.");
    } finally {
      if (current()) { active.current = null; setBusy(false); }
    }
  }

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
        <Alert type="warning" message="عملية تصنيف تنتظر تأكيد المالك" />
        <Typography.Paragraph>{pending.change.name} — <bdi>{pending.id}</bdi> — {pending.change.active ? "مفعّل" : "غير مفعّل"}</Typography.Paragraph>
        <Typography.Paragraph>السبب: {pending.change.reason}</Typography.Paragraph>
        <Button disabled={!ready || busy} loading={busy} onClick={() => void save()}>إعادة نفس العملية للتحقق</Button>
      </>}
      {needsRead && <a href={`/catalog/categories?vertical=${verticalId}`}>إعادة قراءة التصنيفات</a>}
      {message && <Alert type="success" role="status" message={message} />}
      {failure && <Alert type="error" role="alert" message={failure} />}
    </Space>
  </Card>;
}
