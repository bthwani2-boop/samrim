"use client";


import { captainStandingStatuses, type OperatorCaptainStandingPage as Page, type OperatorCaptainStanding as Standing, type CaptainStandingStatus as Status } from "@bthwani/dsh";
import { Alert, Button, Card, Input, Select, Space, Table, Tag, Typography } from "antd";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { captainProfilePath, captainStatusLabels as labels, readCaptainPage, readCaptainStanding } from "./captain-standing-browser";

const statuses = captainStandingStatuses.map(value => ({ value, label: labels[value] }));

export default function CaptainsWorkspace({ operatorId, title = "الكباتن" }: Readonly<{ operatorId: string; title?: string }>) {
  const router = useRouter();
  const [lookup, setLookup] = useState("");
  const [lookupError, setLookupError] = useState(false);
  const [status, setStatus] = useState<Status>("PENDING");
  const [cursors, setCursors] = useState([""]);
  const cursor = cursors.at(-1) ?? "";
  const [page, setPage] = useState<Page | null>(null);
  const [selected, setSelected] = useState<Standing | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const detailAbort = useRef<AbortController | null>(null);
  const listAbort = useRef<AbortController | null>(null);
  const activePage = useRef<Page | null>(null);

  const invalidate = useCallback(() => {
    listAbort.current?.abort();
    detailAbort.current?.abort();
    activePage.current = null;
    setLoading(true);
    setError("");
    setPage(null);
    setSelected(null);
  }, []);
  const refresh = useCallback(() => {
    invalidate();
    setCursors([""]);
    setRevision(value => value + 1);
  }, [invalidate]);

  useEffect(() => {
    const onReturn = () => {
      if (document.visibilityState === "visible") refresh();
    };
    document.addEventListener("visibilitychange", onReturn);
    window.addEventListener("focus", onReturn);
    return () => {
      document.removeEventListener("visibilitychange", onReturn);
      window.removeEventListener("focus", onReturn);
    };
  }, [refresh]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: refresh revision deliberately refetches the current page.
  useEffect(() => {
    invalidate();
    const controller = new AbortController();
    listAbort.current = controller;
    void readCaptainPage(status, cursor || undefined, operatorId, controller.signal)
      .then(value => {
        if (controller.signal.aborted) return;
        activePage.current = value;
        setPage(value);
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "تعذّرت القراءة.");
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
        if (listAbort.current === controller) listAbort.current = null;
      });
    return () => { controller.abort(); detailAbort.current?.abort(); activePage.current = null; };
  }, [status, cursor, revision, invalidate, operatorId]);

  const showDetail = useCallback(async (actorId: string) => {
    if (!page || activePage.current !== page || !page.items.some(item => item.actorId === actorId)) return;
    detailAbort.current?.abort();
    const controller = new AbortController();
    detailAbort.current = controller;
    setSelected(null);
    setError("");
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]);
      const value = await readCaptainStanding(actorId, operatorId, signal);
      if (!controller.signal.aborted && activePage.current === page) setSelected(value);
    } catch (reason) {
      if (!controller.signal.aborted && activePage.current === page) {
        activePage.current = null;
        setPage(null);
        setError(reason instanceof Error ? reason.message : "تعذّرت قراءة التفاصيل.");
      }
    } finally {
      if (detailAbort.current === controller) detailAbort.current = null;
    }
  }, [page, operatorId]);

  const openProfile = (actorId: string) => {
    const path = captainProfilePath(actorId);
    if (!path) {
      setLookupError(true);
      return;
    }
    // Use the existing authorized detail route, never a client-side roster search.
    router.push(path);
  };
  const navigate = (next: string[]) => {
    if (!page || activePage.current !== page || next.at(-1) === cursor) return;
    invalidate();
    setCursors(next);
  };

  return (
    <main style={{ padding: 24, maxWidth: 1100, marginInline: "auto" }} aria-labelledby="captains-heading">
      <Typography.Title level={1} id="captains-heading">{title}</Typography.Title>
      <Typography.Paragraph>مراجعة الحالة التشغيلية الحالية لدى DSH. هذه شاشة قراءة فقط؛ لا تمنح صلاحيات الكابتن ولا تغيّر حالته.</Typography.Paragraph>
      <Space wrap style={{ marginBottom: 16 }}>
        <Select aria-label="تصفية حالة الكباتن" value={status} style={{ minWidth: 180 }}
          options={[...statuses]} onChange={(value: Status) => { setStatus(value); refresh(); }} />
        <a href="/captains/registrations">تسجيلات الراغبين بالانضمام</a>
      </Space>
      <form onSubmit={event => { event.preventDefault(); openProfile(lookup); }} style={{ marginBottom: 16 }}>
        <Space wrap>
          <Input aria-label="معرّف الكابتن للبحث المباشر" value={lookup}
            maxLength={128} status={lookupError ? "error" : ""} aria-invalid={lookupError}
            placeholder="معرّف الكابتن الكامل"
            onChange={event => { setLookup(event.target.value); setLookupError(false); }} />
          <Button htmlType="submit" disabled={!lookup}>فتح ملف الكابتن</Button>
        </Space>
        {lookupError && <Typography.Paragraph role="alert" type="danger">أدخل معرّف كابتن صالحًا وكاملًا.</Typography.Paragraph>}
      </form>
      {error && <Alert type="error" showIcon message={error} style={{ marginBottom: 16 }}
        action={<Button onClick={refresh} disabled={loading}>إعادة المحاولة</Button>} />}
      {(loading || (page !== null && !error)) && <Card title="سجل أهلية الكباتن">
        <Table<Standing> rowKey="actorId" size="middle" loading={loading} dataSource={page?.items ?? []}
          pagination={false} locale={{ emptyText: "لا توجد سجلات في هذه الحالة." }}
          columns={[
            { title: "معرّف الكابتن", dataIndex: "actorId", key: "actorId" },
            { title: "الحالة", dataIndex: "status", key: "status",
              render: (value: Status) => <Tag>{labels[value]}</Tag> },
            { title: "الإصدار", dataIndex: "version", key: "version" },
            { title: "التفاصيل", key: "action", render: (_, record) =>
              <Space>
                <Button onClick={() => { void showDetail(record.actorId); }}>عرض سريع</Button>
                <a href={captainProfilePath(record.actorId)}>فتح الملف</a>
              </Space> },
          ]} />
        {(cursor || page?.nextCursor) && <Space wrap style={{ marginTop: 16 }}>
          {cursor && <Button disabled={loading} onClick={() => navigate(cursors.slice(0, -1))}>الصفحة السابقة</Button>}
          {cursors.length > 2 && <Button disabled={loading} onClick={() => navigate([""])}>الصفحة الأولى</Button>}
          {page?.nextCursor && !cursors.includes(page.nextCursor) && <Button disabled={loading}
            onClick={() => { if (page.nextCursor) navigate([...cursors, page.nextCursor]); }}>الصفحة التالية</Button>}
        </Space>}
      </Card>}
      {selected && <Card style={{ marginTop: 16 }} title="الحالة الحالية للكابتن" extra={<Button onClick={() => setSelected(null)}>إغلاق</Button>}>
        <Typography.Paragraph>المعرّف: <Typography.Text copyable>{selected.actorId}</Typography.Text></Typography.Paragraph>
        <Typography.Paragraph>الحالة: {labels[selected.status]}</Typography.Paragraph>
        <Typography.Paragraph>الإصدار: {selected.version}</Typography.Paragraph>
      </Card>}
    </main>
  );
}
