"use client";


import { captainStandingStatuses, createBrowserCaptainReview, dshDevelopmentBrowserOrigin, type OperatorCaptainStandingPage as Page, type OperatorCaptainStanding as Standing, type CaptainStandingStatus as Status } from "@bthwani/dsh";
import type { BrowserIdentitySession } from "@bthwani/identity";
import { identityDevelopmentBrowserOrigin } from "@bthwani/identity";
import { Alert, Button, Card, Flex, Input, Radio, Space, Table, Tag, Typography } from "antd";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { captainProfilePath, captainStatusLabels as labels } from "./captain-standing-browser";

const statuses = captainStandingStatuses.map(value => ({ value, label: labels[value] }));

export default function CaptainsWorkspace({ session, title = "الكباتن" }: Readonly<{ session: BrowserIdentitySession; title?: string }>) {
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
    const owner = createBrowserCaptainReview(identityDevelopmentBrowserOrigin, dshDevelopmentBrowserOrigin, session);
    void Promise.resolve().then(() => owner.list(controller.signal, { status, limit: 20, ...(cursor ? { cursor } : {}) }))
      .then(({ value }) => {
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
  }, [status, cursor, revision, invalidate, session]);

  const showDetail = useCallback(async (actorId: string) => {
    if (!page || activePage.current !== page || !page.items.some(item => item.actorId === actorId)) return;
    detailAbort.current?.abort();
    const controller = new AbortController();
    detailAbort.current = controller;
    setSelected(null);
    setError("");
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]);
      const { value } = await createBrowserCaptainReview(identityDevelopmentBrowserOrigin, dshDevelopmentBrowserOrigin, session).detail(signal, actorId);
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
  }, [page, session]);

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
    <main style={{ width: "100%", minWidth: 0, paddingBlock: 16 }} aria-labelledby="captains-heading">
      <Flex justify="space-between" align="start" wrap="wrap" gap={12}>
        <div>
          <Typography.Title level={1} id="captains-heading" style={{ marginBlockEnd: 8 }}>{title}</Typography.Title>
          <Typography.Paragraph type="secondary">مراجعة أهلية الكباتن والانتقال إلى ملفاتهم.</Typography.Paragraph>
        </div>
        <Button href="/captains/registrations">تسجيلات الراغبين بالانضمام</Button>
      </Flex>
      <Card size="small">
        <Flex vertical gap={16}>
          <Flex align="end" wrap="wrap" gap={16}>
            <Flex vertical gap={6} style={{ flex: "2 1 340px", minWidth: 0 }}>
              <span id="captains-status-label">حالة الكابتن</span>
              <Radio.Group aria-labelledby="captains-status-label" value={status}
                options={[...statuses]} onChange={event => {
                  const value = event.target.value;
                  if (captainStandingStatuses.includes(value)) { setStatus(value); refresh(); }
                }} style={{ display: "flex", flexWrap: "wrap", gap: 8 }} />
            </Flex>
            <form onSubmit={event => { event.preventDefault(); openProfile(lookup); }}
              style={{ flex: "2 1 320px", minWidth: 0 }}>
              <Flex vertical gap={6}>
                <label htmlFor="captain-lookup">معرّف الكابتن للبحث المباشر</label>
                <Flex wrap="wrap" gap={8}>
                  <Input id="captain-lookup" dir="ltr" aria-label="معرّف الكابتن للبحث المباشر" value={lookup}
                    maxLength={128} status={lookupError ? "error" : ""} aria-invalid={lookupError}
                    aria-describedby={lookupError ? "captain-lookup-error" : undefined}
                    placeholder="معرّف الكابتن الكامل" style={{ flex: "2 1 340px", minWidth: 0 }}
                    onChange={event => { setLookup(event.target.value); setLookupError(false); }} />
                  <Button htmlType="submit" disabled={!lookup}>فتح ملف الكابتن</Button>
                </Flex>
                {lookupError && <Typography.Text id="captain-lookup-error" role="alert" type="danger">أدخل معرّف كابتن صالحًا وكاملًا.</Typography.Text>}
              </Flex>
            </form>
          </Flex>
          {error && <Alert type="error" showIcon title={error}
            action={<Button onClick={refresh} disabled={loading}>إعادة المحاولة</Button>} />}
          {(loading || (page !== null && !error)) && (
            <section aria-labelledby="captain-registry-title" aria-busy={loading}>
              <Flex align="center" justify="space-between" wrap="wrap" gap={8}>
                <Typography.Title level={2} id="captain-registry-title" style={{ margin: 0, fontSize: 18 }}>سجل أهلية الكباتن</Typography.Title>
                <Typography.Text type="secondary" role="status">{loading ? "جارٍ تحميل السجل…" : `${page?.items.length ?? 0} في هذه الصفحة`}</Typography.Text>
              </Flex>
              <Table<Standing> rowKey="actorId" size="middle" loading={loading} dataSource={page?.items ?? []}
                style={{ marginBlockStart: 12 }} scroll={{ x: 680 }}
                pagination={false} locale={{ emptyText: "لا توجد سجلات في هذه الحالة." }}
                columns={[
                  { title: "معرّف الكابتن", dataIndex: "actorId", key: "actorId",
                    render: (id: string) => <bdi dir="ltr" style={{ overflowWrap: "anywhere" }}>{id}</bdi> },
                  { title: "الحالة", dataIndex: "status", key: "status", width: 150,
                    render: (value: Status) => <Tag>{labels[value]}</Tag> },
                  { title: "الإصدار", dataIndex: "version", key: "version", width: 90 },
                  { title: "التفاصيل", key: "action", width: 220, render: (_, record) => {
                    const profile = captainProfilePath(record.actorId);
                    return <Space wrap>
                      <Button onClick={() => { void showDetail(record.actorId); }}>عرض سريع</Button>
                      {profile && <Button type="link" href={profile}>فتح الملف</Button>}
                    </Space>;
                  } },
                ]} />
              {(cursor || page?.nextCursor) && <Space wrap style={{ marginTop: 16 }}>
                {cursor && <Button disabled={loading} onClick={() => navigate(cursors.slice(0, -1))}>الصفحة السابقة</Button>}
                {cursors.length > 2 && <Button disabled={loading} onClick={() => navigate([""])}>الصفحة الأولى</Button>}
                {page?.nextCursor && !cursors.includes(page.nextCursor) && <Button disabled={loading}
                  onClick={() => { if (page.nextCursor) navigate([...cursors, page.nextCursor]); }}>الصفحة التالية</Button>}
              </Space>}
            </section>
          )}
          {selected && <Card size="small" title="الحالة الحالية للكابتن" extra={<Button onClick={() => setSelected(null)}>إغلاق</Button>}>
            <Typography.Paragraph>المعرّف: <Typography.Text copyable><bdi dir="ltr">{selected.actorId}</bdi></Typography.Text></Typography.Paragraph>
            <Typography.Paragraph>الحالة: {labels[selected.status]}</Typography.Paragraph>
            <Typography.Paragraph>الإصدار: {selected.version}</Typography.Paragraph>
          </Card>}
        </Flex>
      </Card>
    </main>
  );
}
