import { type CatalogVertical, type CatalogVerticalPage, prepareCatalogVerticalChange } from "@bthwani/dsh";
import type { BrowserIdentitySession } from "@bthwani/identity";
import { useMemo, useState } from "react";
import { Link } from "react-router";
import { OperatorAlert, OperatorButton, OperatorCard } from "../../components/operator-ui";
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

  return <OperatorCard title="إدارة المجالات التجارية" size="small">
    <div className="op-stack">
      <p>التعطيل يوقف الأهلية المستقبلية دون حذف المتاجر أو التصنيفات أو تعديل الاتفاقيات المالية.</p>
      {!needsRead && !pending && <>
        <div><OperatorButton disabled={locked} onClick={() => select(null)}>مجال جديد</OperatorButton></div>
        <p role="status">عدد المجالات في الصفحة: {page.items.length}</p>
        {page.items.length === 0 ? <p>لا توجد مجالات في هذه الصفحة.</p> :
          <div className={styles.tableScroll}><table className={styles.table} aria-label="سجل المجالات التجارية">
            <thead><tr><th scope="col">المعرف</th><th scope="col">الحالة</th><th scope="col">الإصدار</th><th scope="col">الإجراء</th></tr></thead>
            <tbody>{page.items.map(item => <tr key={item.id}>
              <td><Link to={`/catalog/categories?vertical=${item.id}`}><bdi>{item.id}</bdi></Link></td>
              <td>{item.active ? "مفعّل" : "غير مفعّل"}</td><td>{item.version}</td>
              <td><OperatorButton size="small" disabled={locked} onClick={() => select(item)}>تعديل {item.id}</OperatorButton></td>
            </tr>)}</tbody>
          </table></div>}
        <h4>{editing ? "تعديل المجال" : "إنشاء مجال تجاري"}</h4>
        <label className="op-field" htmlFor="vertical-id"><span className="op-field__label">معرف المجال</span><input className="op-input" id="vertical-id" value={id} disabled={locked || editing !== null} onChange={event => setId(event.target.value)} maxLength={64} /></label>
        <label className="op-check"><input type="checkbox" checked={enabled} disabled={locked} onChange={event => setEnabled(event.target.checked)} /><span>مجال مفعّل</span></label>
        <label className="op-field" htmlFor="vertical-reason"><span className="op-field__label">سبب التعديل</span><textarea className="op-textarea" id="vertical-reason" value={reason} disabled={locked} onChange={event => setReason(event.target.value)} rows={2} /></label>
        <div><OperatorButton variant="primary" disabled={locked || !draft} onClick={() => void save()}>حفظ المجال لدى DSH</OperatorButton></div>
      </>}
      {pending && <>
        <OperatorAlert type="warning" title="عملية مجال تجاري تنتظر تأكيد المالك" />
        <p><bdi>{pending.id}</bdi> — {pending.change.active ? "مفعّل" : "غير مفعّل"}</p>
        <p>السبب: {pending.change.reason}</p>
        <div><OperatorButton disabled={!ready || busy} loading={busy} onClick={() => void save()}>إعادة نفس العملية للتحقق</OperatorButton></div>
      </>}
      {needsRead && <a href="/catalog/categories">إعادة قراءة المجالات</a>}
      {message && <OperatorAlert type="success" title={message} />}
      {failure && <OperatorAlert type="error" title={failure} />}
    </div>
  </OperatorCard>;
}
