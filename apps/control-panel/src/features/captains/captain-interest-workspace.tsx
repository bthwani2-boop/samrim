import type { OperatorCaptainInterestFilter, OperatorCaptainInterestPage } from "@bthwani/dsh";
import { useEffect, useRef, useState, useTransition } from "react";
import { Link, useNavigate } from "react-router";
import { OperatorAlert, OperatorButton, OperatorCard, OperatorTag } from "../../components/operator-ui";
import { captainInterestSearch, captainInterestHref as href } from "./captain-interest-query";

type ContactResult = "confirmed" | "denied" | "rejected" | "unknown";

const vehicleLabels: Record<string, string> = {
  MOTORCYCLE: "دراجة نارية", ELECTRIC: "دراجة كهربائية",
  BICYCLE: "دراجة هوائية", NONE: "بدون دراجة",
};
const phoneLabels: Record<string, string> = {
  SMART: "هاتف ذكي", BASIC: "هاتف عادي", NONE: "بدون هاتف",
};
const vehicleOptions = Object.entries(vehicleLabels).map(([value, label]) => ({ value, label }));

export default function CaptainInterestWorkspace({ filter, page, contact, error }: Readonly<{
  filter: OperatorCaptainInterestFilter;
  page: OperatorCaptainInterestPage | null;
  contact: (id: number) => Promise<ContactResult>;
  error?: string;
}>) {
  const routeNavigate = useNavigate();
  const [city, setCity] = useState(filter.city ?? "");
  const [vehicle, setVehicle] = useState<string>(filter.vehicle ?? "");
  const [contacted, setContacted] = useState(filter.contacted === undefined ? "" : String(filter.contacted));
  const [history, setHistory] = useState<number[]>([]);
  const [pending, startTransition] = useTransition();
  const [updating, setUpdating] = useState<number | null>(null);
  const [message, setMessage] = useState("");
  const [concealed, setConcealed] = useState(false);
  const busy = useRef(false);
  const first = href(filter);
  const current = href(filter, filter.before);
  const unavailable = !first || !current || pending || concealed || updating !== null;

  // Full document on return avoids restored RSC/browser caches carrying
  // candidate data or pagination from a previous verified actor.
  useEffect(() => {
    if (!first) return;
    let returned = false;
    const refresh = () => {
      if (returned || document.visibilityState !== "visible") return;
      returned = true;
      setConcealed(true);
      if (!busy.current) window.location.replace(first);
    };
    const visibility = () => {
      if (document.visibilityState === "hidden") setConcealed(true);
      else refresh();
    };
    const restored = (event: PageTransitionEvent) => { if (event.persisted) refresh(); };
    window.addEventListener("focus", refresh);
    window.addEventListener("pageshow", restored);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      window.removeEventListener("focus", refresh);
      window.removeEventListener("pageshow", restored);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [first]);

  function navigate(target: string | null, nextHistory: number[]) {
    if (unavailable || busy.current) return;
    if (!target) {
      setMessage("معاملات البحث تتجاوز حدود الطلب. اختصر اسم المدينة.");
      return;
    }
    setHistory(nextHistory);
    setMessage("");
    startTransition(() => {
      if (target === current) window.location.reload();
      else void routeNavigate(target, { replace: true });
    });
  }

  function search(nextCity: string, nextVehicle: string, nextContacted: string) {
    const target = captainInterestSearch(nextCity, nextVehicle, nextContacted);
    if (!target) {
      setMessage("معاملات البحث غير صالحة. استخدم اسم مدينة صالحًا ضمن حدود الطلب.");
      return;
    }
    navigate(target, []);
  }

  async function markContacted(id: number) {
    if (!first || unavailable || busy.current || !page?.items.some(item => item.id === id && !item.contacted)) return;
    busy.current = true;
    setUpdating(id);
    setMessage("");
    try {
      const result = await contact(id);
      if (result === "confirmed") {
        setConcealed(true);
        window.location.replace(first);
        return;
      }
      setConcealed(true);
      setMessage(result === "denied" ? "انتهت صلاحية وصول المشغّل لهذه البيانات."
        : result === "rejected" ? "رفضت الخدمة تحديث التسجيل. أعد قراءة القائمة."
        : "لم يتم تأكيد تحديث التسجيل. أعد قراءة القائمة قبل المحاولة مرة أخرى.");
    } catch {
      setConcealed(true);
      setMessage("لم يتم تأكيد تحديث التسجيل. أعد قراءة القائمة قبل المحاولة مرة أخرى.");
    } finally {
      busy.current = false;
      setUpdating(null);
    }
  }

  return (
    <main style={{ padding: 24, maxWidth: 1220, marginInline: "auto" }} aria-labelledby="captain-interest-heading">
      <h1 id="captain-interest-heading">تسجيلات الراغبين بالانضمام ككباتن</h1>
      <p>
        بيانات اتصال داخلية فقط. لا تُنشئ حساب كابتن ولا يتلقى المتقدم تحديثات.
        اختر من تريد التواصل معه هاتفيًا.
      </p>
      <div className="op-row" style={{ marginBottom: 16 }}>
        <input className="op-input" aria-label="المدينة" placeholder="ابحث بالمدينة" value={city} disabled={unavailable}
          onChange={event => setCity(event.target.value)} style={{ width: 175 }}
          onKeyDown={event => { if (event.key === "Enter") search(city, vehicle, contacted); }} />
        <select className="op-select" aria-label="نوع الدراجة" style={{ width: "auto", minWidth: 170 }} value={vehicle} disabled={unavailable}
          onChange={event => { setVehicle(event.target.value); search(city, event.target.value, contacted); }}>
          <option value="">كل الدراجات</option>
          {vehicleOptions.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
        </select>
        <select className="op-select" aria-label="حالة الاتصال" style={{ width: "auto", minWidth: 160 }} value={contacted} disabled={unavailable}
          onChange={event => { setContacted(event.target.value); search(city, vehicle, event.target.value); }}>
          <option value="">كل التسجيلات</option>
          <option value="false">لم يتم الاتصال</option>
          <option value="true">تم الاتصال</option>
        </select>
        <OperatorButton disabled={unavailable} onClick={() => search(city, vehicle, contacted)}>بحث</OperatorButton>
        <Link to="/captains">الكباتن المعتمدون</Link>
      </div>
      {(error || message) && (
        <div className="op-stack" style={{ marginBottom: 16 }}>
          <OperatorAlert type="error" title={message || error} />
          <div>
            <OperatorButton disabled={pending || updating !== null} onClick={() => { if (first) window.location.replace(first); }}>إعادة المحاولة</OperatorButton>
          </div>
        </div>
      )}
      {pending && <p role="status">جارٍ تحميل التسجيلات…</p>}
      {updating !== null && <p role="status">جارٍ تأكيد تحديث التسجيل…</p>}
      {!unavailable && page && <OperatorCard title="استمارات التسجيل">
        {page.items.length === 0 ? <p>لا توجد تسجيلات مطابقة.</p> : (
          <div className="op-table-wrap">
            <table className="op-table">
              <thead>
                <tr>
                  <th scope="col">الاسم</th>
                  <th scope="col">الهاتف</th>
                  <th scope="col">المدينة</th>
                  <th scope="col">الحي</th>
                  <th scope="col">الدراجة</th>
                  <th scope="col">ترقيم</th>
                  <th scope="col">الهاتف المستخدم</th>
                  <th scope="col">خبرة</th>
                  <th scope="col">الاتصال</th>
                </tr>
              </thead>
              <tbody>
                {page.items.map(row => (
                  <tr key={row.id}>
                    <td>{row.name}</td>
                    <td><bdi dir="ltr">{row.phone}</bdi></td>
                    <td>{row.city}</td>
                    <td>{row.district}</td>
                    <td>{vehicleLabels[row.vehicleType] ?? row.vehicleType}</td>
                    <td>{row.plateRegistered === undefined ? "لا ينطبق" : row.plateRegistered ? "نعم" : "لا"}</td>
                    <td>{phoneLabels[row.phoneType] ?? row.phoneType}</td>
                    <td title={row.experienceDetails ?? ""}>{row.experienced ? "نعم" : "لا"}</td>
                    <td>
                      {row.contacted ? <OperatorTag>تم الاتصال</OperatorTag> :
                        <OperatorButton size="small" onClick={() => { void markContacted(row.id); }}>تم الاتصال</OperatorButton>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {(filter.before !== undefined || page.nextCursor) && <div className="op-row" style={{ marginTop: 16 }}>
          {filter.before !== undefined && <OperatorButton onClick={() => {
            const previous = history.slice(0, -1);
            navigate(href(filter, previous.at(-1)), previous);
          }}>الصفحة السابقة</OperatorButton>}
          {page.nextCursor && <OperatorButton onClick={() => {
            const next = Number(page.nextCursor);
            const previous = filter.before === undefined ? [] : history.at(-1) === filter.before ? history : [filter.before];
            navigate(href(filter, next), [...previous, next]);
          }}>الصفحة التالية</OperatorButton>}
        </div>}
      </OperatorCard>}
    </main>
  );
}
