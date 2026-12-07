"use client";

import type { OperatorCaptainInterest, OperatorCaptainInterestFilter, OperatorCaptainInterestPage } from "@bthwani/dsh";
import { Alert, Button, Card, Input, Select, Space, Table, Tag, Typography } from "antd";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";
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
  const router = useRouter();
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
      if (target === current) router.refresh();
      else router.replace(target, { scroll: false });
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
      <Typography.Title level={1} id="captain-interest-heading">تسجيلات الراغبين بالانضمام ككباتن</Typography.Title>
      <Typography.Paragraph>
        بيانات اتصال داخلية فقط. لا تُنشئ حساب كابتن ولا يتلقى المتقدم تحديثات.
        اختر من تريد التواصل معه هاتفيًا.
      </Typography.Paragraph>
      <Space wrap style={{ marginBottom: 16 }}>
        <Input aria-label="المدينة" placeholder="ابحث بالمدينة" value={city} disabled={unavailable}
          onChange={event => setCity(event.target.value)} style={{ width: 175 }}
          onPressEnter={() => search(city, vehicle, contacted)} />
        <Select aria-label="نوع الدراجة" style={{ minWidth: 170 }} value={vehicle} disabled={unavailable}
          options={[{ value: "", label: "كل الدراجات" }, ...vehicleOptions]}
          onChange={value => { setVehicle(value); search(city, value, contacted); }} />
        <Select aria-label="حالة الاتصال" style={{ minWidth: 160 }} value={contacted} disabled={unavailable}
          options={[{ value: "", label: "كل التسجيلات" }, { value: "false", label: "لم يتم الاتصال" },
            { value: "true", label: "تم الاتصال" }]}
          onChange={value => { setContacted(value); search(city, vehicle, value); }} />
        <Button disabled={unavailable} onClick={() => search(city, vehicle, contacted)}>بحث</Button>
        <Link prefetch={false} href="/captains">الكباتن المعتمدون</Link>
      </Space>
      {(error || message) && <Alert type="error" showIcon title={message || error} style={{ marginBottom: 16 }}
        action={<Button disabled={pending || updating !== null} onClick={() => { if (first) window.location.replace(first); }}>إعادة المحاولة</Button>} />}
      {pending && <p role="status">جارٍ تحميل التسجيلات…</p>}
      {updating !== null && <p role="status">جارٍ تأكيد تحديث التسجيل…</p>}
      {!unavailable && page && <Card title="استمارات التسجيل">
        <Table<OperatorCaptainInterest> rowKey="id" dataSource={page.items} pagination={false} size="middle"
          locale={{ emptyText: "لا توجد تسجيلات مطابقة." }} scroll={{ x: 960 }}
          columns={[
            { title: "الاسم", dataIndex: "name", key: "name" },
            { title: "الهاتف", dataIndex: "phone", key: "phone",
              render: (phone: string) => <Typography.Text copyable={{ text: phone }}>{phone}</Typography.Text> },
            { title: "المدينة", dataIndex: "city", key: "city" },
            { title: "الحي", dataIndex: "district", key: "district" },
            { title: "الدراجة", dataIndex: "vehicleType", key: "vehicleType",
              render: (value: string) => vehicleLabels[value] ?? value },
            { title: "ترقيم", key: "plateRegistered",
              render: (_, row) => row.plateRegistered === undefined ? "لا ينطبق" : row.plateRegistered ? "نعم" : "لا" },
            { title: "الهاتف المستخدم", dataIndex: "phoneType", key: "phoneType",
              render: (value: string) => phoneLabels[value] ?? value },
            { title: "خبرة", key: "experienced",
              render: (_, row) => row.experienced
                ? <Typography.Text title={row.experienceDetails ?? ""}>نعم</Typography.Text> : "لا" },
            { title: "الاتصال", key: "contacted",
              render: (_, row) => row.contacted ? <Tag color="default">تم الاتصال</Tag> :
                <Button onClick={() => { void markContacted(row.id); }}>تم الاتصال</Button> },
          ]} />
        {(filter.before !== undefined || page.nextCursor) && <Space wrap style={{ marginTop: 16 }}>
          {filter.before !== undefined && <Button onClick={() => {
            const previous = history.slice(0, -1);
            navigate(href(filter, previous.at(-1)), previous);
          }}>الصفحة السابقة</Button>}
          {page.nextCursor && <Button onClick={() => {
            const next = Number(page.nextCursor);
            const previous = filter.before === undefined ? [] : history.at(-1) === filter.before ? history : [filter.before];
            navigate(href(filter, next), [...previous, next]);
          }}>الصفحة التالية</Button>}
        </Space>}
      </Card>}
    </main>
  );
}
