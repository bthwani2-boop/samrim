import { useMobileAppearance } from "@bthwani/expo-experience/appearance";
import { CryptoDigestAlgorithm, digest } from "expo-crypto";
import { getDocumentAsync } from "expo-document-picker";
import { useLayoutEffect, useRef, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import type { MerchantStoreViewLifetime } from "../access/store-view-lifetime";
import { catalogImportByteLimit, createCatalogImportSourceFromRows, decodeCatalogCsvBytes, previewCatalogCsv, readCatalogFileBytes, reviewCatalogImportRows } from "./catalog-import-data";
import CatalogImportRun from "./catalog-import-run";
import { previewCatalogXlsx } from "./catalog-import-xlsx";
import { runCatalogRead } from "./catalog-read";
import { readMerchantCatalogPage } from "./catalog-transport";
import MerchantCatalogDraftForm from "./merchant-catalog-draft-form";

type Interaction = "review" | "run" | "draft";
type Lease = { isCurrent: () => boolean; release: () => void };
type ReviewAttempt = { controller: AbortController; lease: Lease };
type PreviewRow = ReturnType<typeof previewCatalogCsv>[number];
type ReviewSource = ReturnType<typeof createCatalogImportSourceFromRows>;
type DraftSelection = { row: PreviewRow; lease: Lease };

function CatalogImportPreview({ visit, actorId, storeId, onChanged }: Readonly<{ visit: MerchantStoreViewLifetime; actorId: string; storeId: string; onChanged?: (() => void) | undefined }>) {
  const { theme } = useMobileAppearance();
  const [rows, setRows] = useState<ReturnType<typeof previewCatalogCsv>>([]);
  const [page, setPage] = useState(0);
  const [activity, setActivity] = useState<Interaction | null>(null);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState<"all" | "existing-store-name" | "owner-review" | "invalid" | "duplicate-name">("all");
  const [selected, setSelected] = useState<DraftSelection | null>(null);
  const [notice, setNotice] = useState("");
  const [sourceSha256,setSourceSha256]=useState("");
  const [source, setSource] = useState<ReviewSource | null>(null);
  const sourceRef = useRef<ReviewSource | null>(null);
  const [reviewController, setReviewController] = useState<AbortController | null>(null);
  const reviewedRows = useRef<readonly PreviewRow[]>(rows);
  const active = useRef<ReviewAttempt | null>(null);
  const interaction = useRef<Lease | null>(null);
  const mounted = useRef(false);
  const busy = activity === "review";
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      interaction.current = null;
      active.current?.controller.abort();
      active.current = null;
      sourceRef.current = null;
    };
  }, []);

  // One synchronous admission owner for the three competing interactions.
  // React state projects that owner for rendering; stale callbacks cannot
  // acquire or release another operation's lease.
  function begin(kind: Interaction): Lease | null {
    if (!visit.current() || !mounted.current || interaction.current !== null) return null;
    const lease: Lease = {
      isCurrent: () => visit.current() && mounted.current && interaction.current === lease,
      release: () => {
        if (!lease.isCurrent()) return;
        interaction.current = null;
        setActivity(null);
      },
    };
    interaction.current = lease;
    setActivity(kind);
    return lease;
  }

  function retainSource(next: ReviewSource | null) {
    sourceRef.current = next;
    setSource(next);
  }

  function clearPreview() {
    const empty: PreviewRow[] = [];
    reviewedRows.current = empty;
    setRows(empty);
    setSourceSha256("");
    setPage(0);
    setFilter("all");
  }

  function cancelReview() {
    const attempt = active.current;
    if (!reviewController || attempt?.controller !== reviewController || !attempt.lease.isCurrent()) return;
    active.current = null;
    attempt.controller.abort();
    setReviewController(null);
    attempt.lease.release();
    setNotice("أُلغيت مراجعة الملف. يمكنك إعادة المحاولة.");
  }

  function openDraft(row: PreviewRow) {
    if (!row.editableDraft || !reviewedRows.current.includes(row)) return;
    const lease = begin("draft");
    if (lease) setSelected({ row, lease });
  }

  function closeDraft(selection: DraftSelection, changed = false) {
    if (!selection.lease.isCurrent()) return;
    setSelected(null);
    if (changed) clearPreview();
    selection.lease.release();
  }

  // Both the picker and a subsequent refresh use the same review lifecycle.
  // Old owner observations are withdrawn synchronously before either starts.
  function startReview(): ReviewAttempt | null {
    const lease = begin("review");
    if (!lease) return null;
    const attempt = { controller: visit.request(), lease };
    active.current = attempt;
    setError("");
    setNotice("");
    clearPreview();
    return attempt;
  }

  function publishReview(attempt: ReviewAttempt, input: ReviewSource, reviewed: PreviewRow[]) {
    attempt.controller.signal.throwIfAborted();
    if (active.current !== attempt || !attempt.lease.isCurrent() || sourceRef.current !== input) return;
    reviewedRows.current = reviewed;
    setSourceSha256(input.sourceSha256);
    setRows(reviewed);
  }

  function reviewFailed(attempt: ReviewAttempt, cause: unknown) {
    if (active.current !== attempt || !attempt.lease.isCurrent()) return;
    if (attempt.controller.signal.aborted) {
      setError("انتهت مهلة فحص الكتالوج؛ لم تُعرض نتائج جزئية. أعد المحاولة.");
      return;
    }
    const code = cause instanceof Error ? cause.message : "";
    setError(code === "CSV_LIMIT" || code === "XLSX_LIMIT" ? "يتجاوز الملف حد المعاينة المحلية: 8 ميغابايت أو 5000 سجل، أو تعذّر التحقق من حجمه."
      : code === "CATALOG_EXPORT_LIMIT" ? "تعذّرت مطابقة جميع عروض المتجر ضمن حد القراءة؛ لم تُعرض نتائج جزئية."
      : code.startsWith("CSV_") || code.startsWith("XLSX_") ? "ملف CSV أو XLSX غير صالح أو يحتوي بنية غير مدعومة. استخدم ورقة واحدة والأعمدة المحددة من دون صيغ أو روابط خارجية."
      : "تعذّرت قراءة الملف أو التحقق من صلاحية المتجر لدى DSH.");
  }

  function finishReview(attempt: ReviewAttempt) {
    if (active.current !== attempt || !attempt.lease.isCurrent()) return;
    active.current = null;
    setReviewController(null);
    attempt.lease.release();
    attempt.controller.abort();
  }

  async function choose() {
    const attempt = startReview();
    if (!attempt) return;
    retainSource(null);
    const { signal } = attempt.controller;
    let webUri: string | undefined;
    try {
      // Start the picker directly from the user gesture (required by Web).
      // No native cache copy or upload: only the chosen document is read.
      const picked = await getDocumentAsync({
        type: ["text/csv", "text/comma-separated-values", "application/vnd.ms-excel", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
        multiple: false, base64: false, copyToCacheDirectory: false,
      });
      if (picked.canceled) return;
      const asset = picked.assets[0];
      if (Platform.OS === "web" && asset?.uri.startsWith("blob:")) webUri = asset.uri;
      signal.throwIfAborted();
      const kind = asset?.name.toLowerCase().endsWith(".xlsx") ? "xlsx" : "csv";
      if (!asset || picked.assets.length !== 1 || !/\.(csv|xlsx)$/i.test(asset.name)) throw new Error("CSV_FORMAT");
      if (asset.size !== undefined && asset.size > catalogImportByteLimit) throw new Error("CSV_LIMIT");
      setReviewController(attempt.controller);
      const result = await runCatalogRead(attempt.controller, (...args) => readMerchantCatalogPage(...args, visit.session), async ({ read, check }) => {
        // Verify the current Store grant before accessing selected file content.
        await read(storeId, actorId, signal, { limit: 1 });
        const fs = Platform.OS === "web" ? null : await import("expo-file-system");
        check();
        const file = fs ? new fs.File(asset.uri) : asset.file;
        if (!file) throw new Error("CSV_FORMAT");
        const { bytes } = await readCatalogFileBytes(file, signal, check);
        check();
        const sourceDigest = Array.from(new Uint8Array(await digest(CryptoDigestAlgorithm.SHA256, bytes)), b => b.toString(16).padStart(2, "0")).join("");
        check();
        const rows = kind === "xlsx"
          ? await previewCatalogXlsx(bytes, signal, check)
          : previewCatalogCsv(decodeCatalogCsvBytes(bytes));
        check();
        const input = createCatalogImportSourceFromRows(rows, sourceDigest);
        check();
        if (active.current !== attempt || !attempt.lease.isCurrent()) return null;
        retainSource(input);
        const reviewed = await reviewCatalogImportRows(input.rows, actorId, storeId, signal, read);
        return { input, reviewed };
      });
      if (result) publishReview(attempt, result.input, result.reviewed);
    } catch (cause) {
      reviewFailed(attempt, cause);
    } finally {
      try {
        if (webUri) URL.revokeObjectURL(webUri);
      } finally {
        finishReview(attempt);
      }
    }
  }

  async function refresh(input: ReviewSource) {
    if (sourceRef.current !== input) return;
    const attempt = startReview();
    if (!attempt) return;
    setReviewController(attempt.controller);
    try {
      const reviewed = await runCatalogRead(attempt.controller, (...args) => readMerchantCatalogPage(...args, visit.session), ({ read }) =>
        reviewCatalogImportRows(input.rows, actorId, storeId, attempt.controller.signal, read));
      publishReview(attempt, input, reviewed);
    } catch (cause) {
      reviewFailed(attempt, cause);
    } finally {
      finishReview(attempt);
    }
  }


  const held = rows.filter(row => row.reason === "owner-review").length;
  const existing = rows.filter(row => row.reason === "existing-store-name").length;
  const visible = filter === "all" ? rows : rows.filter(row => row.reason === filter);
  const filters = [
    ["all", "عرض الكل"], ["existing-store-name", "عرض تعارضات المتجر"],
    ["owner-review", "عرض ما يحتاج مراجعة"], ["invalid", "عرض السجلات غير الصالحة"],
    ["duplicate-name", "عرض المكرر في الملف"],
  ] as const;
  const button = { minHeight: 44, justifyContent: "center" as const, borderColor: theme.borderColor,
    borderWidth: 1, borderRadius: 10, paddingHorizontal: 14, paddingVertical: 10 };
  return <View style={{ gap: 8 }}>
    <Text style={{ color: theme.color, fontWeight: "700" }}>فحص ملف المنتجات قبل الاستيراد</Text>
    <Text style={{ color: theme.colorSecondary }}>
      اختر CSV بترميز UTF-8 أو XLSX بورقة واحدة وعناوين الأعمدة name,price_yer,stock_units بهذا الترتيب.
      ترفض المعاينة الصيغ والروابط الخارجية والماكرو والملفات أو البنى التي تتجاوز الحدود المعتمدة.
      تُطابق الأسماء مع عروض المتجر المقروءة من DSH؛ عدم العثور على اسم لا يثبت أهلية إنشاء منتج جديد.
      المعاينة محلية. يمكنك اختيار تعديل مسودة مطابقة أو إنشاء مسودة متجر غير منشورة من صف غير مطابق؛ يعيد DSH فحص الاسم قبل الإنشاء. لا ينشر هذا المسار أي عرض أو يتيح الطلب.
    </Text>
    <Pressable accessibilityRole="button" accessibilityLabel="معاينة ملف المنتجات CSV أو XLSX"
      accessibilityState={{ busy, disabled: activity !== null }} disabled={activity !== null} onPress={() => void choose()} style={button}>
      <Text style={{ color: theme.interactiveText }}>{busy ? "جارٍ فحص الملف…" : "اختيار ملف CSV أو XLSX وفحصه"}</Text>
    </Pressable>
    {source ? <Pressable accessibilityRole="button" accessibilityLabel="إعادة التحقق من الملف نفسه لدى DSH"
      accessibilityState={{ disabled: activity !== null }} disabled={activity !== null}
      onPress={() => void refresh(source)} style={button}>
      <Text style={{ color: theme.interactiveText }}>إعادة التحقق من الملف نفسه</Text>
    </Pressable> : null}
    {source ? <Pressable accessibilityRole="button" accessibilityLabel="مسح الملف والمعاينة"
      accessibilityState={{ disabled: activity !== null }} disabled={activity !== null}
      onPress={() => { if (!interaction.current && mounted.current && sourceRef.current === source) { retainSource(null); clearPreview(); setError(""); setNotice(""); } }} style={button}>
      <Text style={{ color: theme.interactiveText }}>مسح الملف والمعاينة</Text>
    </Pressable> : null}
    {reviewController ? <Pressable accessibilityRole="button" accessibilityLabel="إلغاء مراجعة الملف"
      onPress={cancelReview} style={button}>
      <Text style={{ color: theme.interactiveText }}>إلغاء مراجعة الملف</Text>
    </Pressable> : null}
    {error ? <Text accessibilityRole="alert" style={{ color: theme.warningText }}>{error}</Text> : null}
    {notice ? <Text accessibilityLiveRegion="polite" style={{ color: theme.successText }}>{notice}</Text> : null}
    <CatalogImportRun visit={visit} key={JSON.stringify([actorId,storeId])} actorId={actorId} storeId={storeId}
      rows={rows} sourceSha256={sourceSha256}
      blocked={activity === "review" || activity === "draft"} running={activity === "run"}
      beginRun={() => reviewedRows.current === rows ? begin("run")?.release ?? null : null}
      onChanged={() => { clearPreview(); onChanged?.(); }} />
    {selected !== null ? (() => {
      const row = selected.row;
      if (!row?.editableDraft) return null;
      return <View style={{ gap: 8 }}>
        <Text style={{ color: theme.color }}>السجل {row.row} · مراجعة العرض {row.editableDraft.id}</Text>
        <Text style={{ color: theme.colorSecondary }}>الاسم ومعرّف العرض ثابتان؛ راجع القيم قبل الحفظ. يتحقق DSH من صلاحيتك ونسخة المسودة.</Text>
        <MerchantCatalogDraftForm visit={visit} key={JSON.stringify([actorId, storeId, row.editableDraft.id, row.editableDraft.draftVersion])}
          actorId={actorId} storeId={storeId} draft={row.editableDraft} priceStockOnly
          initialPriceStock={{ priceYer: row.priceYer, stockUnits: Number(row.stockUnits) }}
          onSaved={() => { if (selected.lease.isCurrent()) { setNotice("أكد DSH حفظ تعديل المسودة غير المنشورة. أعد التحقق من الملف نفسه لقراءة أحدث بيانات المتجر."); onChanged?.(); } }}
          onCreated={() => closeDraft(selected, true)} />
        <Pressable accessibilityRole="button" onPress={() => closeDraft(selected)} style={button}>
          <Text style={{ color: theme.interactiveText }}>العودة إلى المعاينة</Text>
        </Pressable>
      </View>;
    })() : rows.length > 0 ? <>
      <Text accessibilityLiveRegion="polite" style={{ color: theme.color }}>
        {rows.length} سجل · {held} يحتاج مراجعة DSH · {existing} اسم موجود في المتجر · {rows.length-held-existing} غير صالح أو مكرر · المعاينة لا تحفظ أي سجل.
      </Text>
      <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
        {filters.map(([value, label]) => <Pressable key={value} accessibilityRole="button"
          accessibilityLabel={label} accessibilityState={{ selected: filter === value }}
          onPress={() => { setFilter(value); setPage(0); }} style={{ ...button, borderWidth: filter === value ? 2 : 1 }}>
          <Text style={{ color: theme.interactiveText }}>{label}</Text>
        </Pressable>)}
      </View>
      {visible.length === 0 ? <Text accessibilityLiveRegion="polite" style={{ color: theme.colorSecondary }}>لا توجد سجلات مطابقة</Text> : null}
      {visible.slice(page*25, (page+1)*25).map(row => <View key={row.row} style={{ gap: 4, padding: 8 }}>
        <Text style={{ color: theme.color }}>السجل {row.row} · {row.reason === "invalid" ? "بيانات غير صالحة" :
          row.reason === "duplicate-name" ? "اسم مكرر في الملف" : row.reason === "existing-store-name" ?
            "اسم موجود في كتالوج المتجر — يحتاج تسوية التعارض" : "يحتاج مراجعة DSH"}</Text>
        {row.reason !== "invalid" ? <Text style={{ color: theme.colorSecondary }}>
          {row.name} · {row.priceYer} ريال يمني · المخزون {row.stockUnits}
        </Text> : null}
        {row.match ? <Text style={{ color: theme.warningText }}>
          {row.match.count === 1 ? `العرض الحالي: ${row.match.priceYer} ريال يمني · المخزون ${row.match.stockUnits} · ${row.match.published ? "منشور" : "غير منشور"}` :
            `توجد ${row.match.count} عروض بالاسم نفسه؛ لم يُحدد أي عرض تلقائيًا.`}
        </Text> : null}
        {row.editableDraft ? <Pressable accessibilityRole="button" accessibilityLabel={`مراجعة تعديل المسودة للسجل ${row.row}`}
          disabled={activity !== null} accessibilityState={{ disabled: activity !== null }} onPress={() => openDraft(row)} style={button}>
          <Text style={{ color: theme.interactiveText }}>مراجعة تعديل المسودة الحالية</Text>
        </Pressable> : null}
      </View>)}
      <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
        <Pressable accessibilityRole="button" disabled={page === 0}
          accessibilityState={{ disabled: page === 0 }} onPress={() => setPage(p => Math.max(0, p-1))} style={button}>
          <Text style={{ color: theme.interactiveText }}>السابق</Text>
        </Pressable>
        <Pressable accessibilityRole="button" disabled={(page+1)*25 >= visible.length}
          accessibilityState={{ disabled: (page+1)*25 >= visible.length }}
          onPress={() => setPage(p => Math.min(Math.max(0, Math.ceil(visible.length/25)-1), p+1))} style={button}>
          <Text style={{ color: theme.interactiveText }}>التالي</Text>
        </Pressable>
      </View>
    </> : null}
  </View>;
}

export default function CatalogImport({ visit, actorId, storeId, onChanged }: Readonly<{ visit: MerchantStoreViewLifetime; actorId: string; storeId: string; onChanged?: (() => void) | undefined }>) {
  return <CatalogImportPreview visit={visit} key={JSON.stringify([actorId, storeId])} actorId={actorId} storeId={storeId} onChanged={onChanged} />;
}
