import { type CatalogCategory, type CatalogCategoryPage, prepareCatalogCategoryChange } from "@bthwani/dsh";
import type { BrowserIdentitySession } from "@bthwani/identity";
import { useMemo, useState } from "react";
import { OperatorAlert, OperatorButton, OperatorCard } from "../../components/operator-ui";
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

  return <OperatorCard title="إدارة التصنيفات" size="small">
    <div className="op-stack">
      <p>المجال التجاري: <bdi>{verticalId}</bdi>. إنشاء فرع يتطلب معرف الأب الموجود في المجال نفسه؛ لا يمكن نقل أب التصنيف بعد الإنشاء.</p>
      {!needsRead && !pending && <>
        <div><OperatorButton disabled={locked} onClick={() => select(null)}>تصنيف جديد</OperatorButton></div>
        <p role="status">عدد التصنيفات في الصفحة: {page.items.length}</p>
        {page.items.length === 0 ? <p>لا توجد تصنيفات في هذه الصفحة.</p> :
          <div className={styles.tableScroll}><table className={styles.table} aria-label="تصنيفات المجال">
            <thead><tr><th scope="col">التصنيف</th><th scope="col">المعرف</th><th scope="col">الأب</th><th scope="col">الحالة</th><th scope="col">الإصدار</th><th scope="col">الإجراء</th></tr></thead>
            <tbody>{page.items.map(item => <tr key={item.id}>
              <td>{item.name}</td><td><bdi>{item.id}</bdi></td>
              <td>{item.parentId ? <bdi>{item.parentId}</bdi> : "تصنيف رئيسي"}</td>
              <td>{item.active ? "مفعّل" : "غير مفعّل"}</td><td>{item.version}</td>
              <td><OperatorButton size="small" disabled={locked} onClick={() => select(item)}>تعديل {item.name}</OperatorButton></td>
            </tr>)}</tbody>
          </table></div>}
        <h4>{editing ? "تعديل التصنيف" : "إنشاء تصنيف"}</h4>
        <label className="op-field" htmlFor="category-id"><span className="op-field__label">معرف التصنيف</span><input className="op-input" id="category-id" value={id} disabled={locked || editing !== null} onChange={event => setId(event.target.value)} maxLength={64} /></label>
        <label className="op-field" htmlFor="category-parent"><span className="op-field__label">معرف الأب (اختياري)</span><input className="op-input" id="category-parent" value={parent} disabled={locked || editing !== null} onChange={event => setParent(event.target.value)} maxLength={64} /></label>
        <label className="op-field" htmlFor="category-name"><span className="op-field__label">اسم التصنيف</span><input className="op-input" id="category-name" value={name} disabled={locked} onChange={event => setName(event.target.value)} /></label>
        <label className="op-check"><input type="checkbox" checked={enabled} disabled={locked} onChange={event => setEnabled(event.target.checked)} /><span>تصنيف مفعّل</span></label>
        <label className="op-field" htmlFor="category-reason"><span className="op-field__label">سبب التعديل</span><textarea className="op-textarea" id="category-reason" value={reason} disabled={locked} onChange={event => setReason(event.target.value)} rows={2} /></label>
        <div><OperatorButton variant="primary" disabled={locked || !draft} onClick={() => void save()}>حفظ التصنيف لدى DSH</OperatorButton></div>
      </>}
      {pending && <>
        <OperatorAlert type="warning" title="عملية تصنيف تنتظر تأكيد المالك" />
        <p>{pending.change.name} — <bdi>{pending.id}</bdi> — {pending.change.active ? "مفعّل" : "غير مفعّل"}</p>
        <p>السبب: {pending.change.reason}</p>
        <div><OperatorButton disabled={!ready || busy} loading={busy} onClick={() => void save()}>إعادة نفس العملية للتحقق</OperatorButton></div>
      </>}
      {needsRead && <a href={`/catalog/categories?vertical=${verticalId}`}>إعادة قراءة التصنيفات</a>}
      {message && <OperatorAlert type="success" title={message} />}
      {failure && <OperatorAlert type="error" title={failure} />}
    </div>
  </OperatorCard>;
}
