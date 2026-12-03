import { type MerchantCatalogDraftChange, type MerchantCatalogDraftEditChange, type MerchantCatalogOffer, normalizeMerchantCatalogDraftName, validMerchantCatalogDraft, validMerchantCatalogDraftEdit } from "@bthwani/dsh";
import { useMobileAppearance } from "@bthwani/tamagui-config/appearance";
import { CryptoDigestAlgorithm, digestStringAsync, randomUUID } from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import { useEffect, useRef, useState } from "react";
import { Platform, Pressable, Text, TextInput, View } from "react-native";
import { withMutationRecoveryLock } from "../mutation-recovery/recovery-lock";
import { submitMerchantCatalogDraft, submitMerchantCatalogDraftEdit } from "./catalog-transport";
import type { CatalogVisit } from "./catalog-visit";

// An uncertain write retains the ORIGINAL payload and operationId. Never
// construct a fresh id until the previous outcome has been confirmed.
const digits = (value: string) => value.replace(/[٠-٩۰-۹]/g, char => String(char.charCodeAt(0) & 15));
const digest = (value: string) => digestStringAsync(CryptoDigestAlgorithm.SHA256, value);
const secureOptions = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };

type DraftAttempt = Readonly<{
  operationId: string;
  fingerprint: string;
  expectedVersion: number | null;
}>;

async function readAttempt(key: string, editing: boolean): Promise<DraftAttempt | null> {
  const raw = Platform.OS === "web"
    ? window.localStorage.getItem(key)
    : await SecureStore.getItemAsync(key, secureOptions);
  if (raw === null) return null;
  const record: DraftAttempt | null = JSON.parse(raw);
  if (!record || Object.keys(record).length !== 3 ||
    typeof record.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(record.fingerprint) ||
    typeof record.operationId !== "string" || !/^[A-Za-z0-9._-]{8,128}$/.test(record.operationId) ||
    (editing
      ? typeof record.expectedVersion !== "number" || !Number.isSafeInteger(record.expectedVersion) ||
        record.expectedVersion < 1 || record.expectedVersion >= Number.MAX_SAFE_INTEGER
      : record.expectedVersion !== null)) {
    throw new Error("Invalid draft recovery metadata");
  }
  return record;
}

async function writeAttempt(key: string, record: DraftAttempt | null) {
  if (Platform.OS === "web") {
    if (record) window.localStorage.setItem(key, JSON.stringify(record));
    else window.localStorage.removeItem(key);
  } else if (record) {
    await SecureStore.setItemAsync(key, JSON.stringify(record), secureOptions);
  } else {
    await SecureStore.deleteItemAsync(key, secureOptions);
  }
}


function clearAttempt(key: string, editing: boolean, operationId: string) {
  return withMutationRecoveryLock(Platform.OS, key, async () => {
    const stored = await readAttempt(key, editing);
    if (stored?.operationId === operationId) await writeAttempt(key, null);
  });
}

export default function MerchantCatalogDraftForm({ visit, actorId, storeId, onCreated, draft, priceStockOnly = false, initialPriceStock, onSaved }: Readonly<{
  visit: CatalogVisit; actorId: string; storeId: string; onCreated: () => void;
  draft?: MerchantCatalogOffer;
  priceStockOnly?: boolean;
  initialPriceStock?: Readonly<{ priceYer: string; stockUnits: number }>;
  onSaved?: () => void;
}>) {
  const { theme } = useMobileAppearance();
  const focused = priceStockOnly && !!draft;
  const [name, setName] = useState(draft?.name ?? "");
  const initialPrice = focused && initialPriceStock ? initialPriceStock.priceYer : draft?.priceYer ?? "";
  const initialStock = focused && initialPriceStock ? String(initialPriceStock.stockUnits) : draft ? String(draft.stockUnits) : "0";
  const [price, setPrice] = useState(initialPrice);
  const [quantity, setQuantity] = useState(initialStock);
  const [pending, setPending] = useState<MerchantCatalogDraftChange | MerchantCatalogDraftEditChange | null>(null);
  const [recovery, setRecovery] = useState<{ key: string; attempt: DraftAttempt | null } | null>(null);
  const [saving, setSaving] = useState(false);
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const [message, setMessage] = useState("");
  const session = useRef<AbortController | null>(null);
  const inFlight = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: changing actor/Store must abort a pending owner mutation.
  useEffect(() => {
    session.current?.abort();
    inFlight.current = false;
    setName(draft?.name ?? "");
    setPrice(initialPrice);
    setQuantity(initialStock);
    setPending(null);
    setRecovery(null);
    setSaving(false);
    setNeedsRefresh(false);
    setMessage("");
    const controller = visit.request();
    session.current = controller;
    if (controller.signal.aborted || !visit.current()) return;
    void (async () => {
      try {
        const key = "bthwani.merchant.catalog-attempt." +
          await digest(JSON.stringify([actorId, storeId, draft?.id ?? null]));
        const attempt = await readAttempt(key, Boolean(draft));
        if (controller.signal.aborted || !visit.current()) return;
        setRecovery({ key, attempt });
        if (attempt) setMessage(focused
          ? "توجد محاولة سابقة غير مؤكدة. أدخل السعر والكمية نفسيهما، أو عد إلى تعديل المسودة الكامل إذا تغيّر الاسم."
          : "توجد محاولة سابقة غير مؤكدة. أدخل القيم نفسها لإعادة التأكيد لدى DSH.");
      } catch {
        if (visit.current() && !controller.signal.aborted) setMessage("تعذّر قراءة سجل الاسترداد. أعد فتح النموذج للمحاولة.");
      }
    })();
    return () => { controller.abort(); };
  }, [actorId, storeId, draft?.id, draft?.draftVersion, focused, initialPriceStock?.priceYer, initialPriceStock?.stockUnits, visit]);
  const rawStock = digits(quantity).trim();
  const normalizedPrice = digits(price).trim();
  const parsedStock = /^[0-9]{1,10}$/.test(rawStock) ? Number(rawStock) : -1;
  const proposed: MerchantCatalogDraftChange = {
    operationId: "preview-draft-0001", name: focused && draft ? draft.name : normalizeMerchantCatalogDraftName(name),
    priceYer: normalizedPrice, stockUnits: parsedStock,
  };
  const proposedEdit = draft ? { ...proposed, expectedVersion: draft.draftVersion } : null;
  const valid = proposedEdit ? validMerchantCatalogDraftEdit(proposedEdit) : validMerchantCatalogDraft(proposed);
  async function submit() {
    if (priceStockOnly && !draft) return;
    if (!visit.current() || !actorId || !storeId || !recovery || needsRefresh || inFlight.current || session.current?.signal.aborted ||
      (!pending && !valid)) return;
    if (draft && (draft.productScope === "SHARED" || draft.storeId !== storeId || draft.published || draft.available ||
      draft.productActive || draft.variantSellable || draft.requiredAttributesValid)) return;
    const controller = session.current;
    if (!controller) return;
    const values = pending ?? proposed;
    const { key } = recovery;
    const editing = Boolean(draft);
    inFlight.current = true;
    setSaving(true);
    setMessage("");
    let dispatchedId: string | undefined;
    try {
      const claim = await withMutationRecoveryLock(Platform.OS, key, async () => {
        if (!visit.current() || controller.signal.aborted) return null;
        const stored = await readAttempt(key, editing);
        const expectedVersion = stored?.expectedVersion ?? proposedEdit?.expectedVersion ?? null;
        const fingerprintFor = (candidate: string) => digest(JSON.stringify([candidate, values.priceYer, values.stockUnits, expectedVersion]));
        const fingerprint = await fingerprintFor(values.name);
        if (controller.signal.aborted || !visit.current()) return null;
        // If another tab already cleared our restored attempt, refresh the
        // catalogue instead of issuing a new ID for the same uncertain write.
        if (recovery.attempt && stored?.operationId !== recovery.attempt.operationId) {
          return { attempt: stored, matchedName: null };
        }
        if (stored) {
          if (stored.fingerprint === fingerprint) return { attempt: stored, matchedName: values.name };
          // Existing recovery records may have been fingerprinted with JavaScript trim.
          const previousName = !pending && !focused ? name.trim() : values.name;
          const matchesPrevious = previousName !== values.name && await fingerprintFor(previousName) === stored.fingerprint;
          return { attempt: stored, matchedName: matchesPrevious ? previousName : null };
        }
        const attempt = { operationId: randomUUID(), fingerprint, expectedVersion };
        await writeAttempt(key, attempt);
        return { attempt, matchedName: values.name };
      });
      if (controller.signal.aborted || !visit.current() || !claim) return;
      const { attempt, matchedName } = claim;
      setRecovery({ key, attempt });
      if (!attempt || matchedName === null) {
        setPending(null);
        setMessage(attempt
          ? focused ? "تختلف القيم عن المحاولة السابقة. أدخل القيم نفسها أو عد إلى تعديل المسودة الكامل." : "تختلف القيم عن المحاولة السابقة. أدخل القيم نفسها لإعادة التأكيد لدى DSH."
          : "تغيّرت محاولة الاسترداد. حدّث الكتالوج قبل المتابعة.");
        if (!attempt) onCreated();
        return;
      }
      const change: MerchantCatalogDraftChange = {
        operationId: attempt.operationId, name: matchedName,
        priceYer: values.priceYer, stockUnits: values.stockUnits,
      };
      const edit = attempt.expectedVersion === null ? null : { ...change, expectedVersion: attempt.expectedVersion };
      setPending(edit ?? change);
      if (!visit.current() || controller.signal.aborted) return;
      dispatchedId = attempt.operationId;
      if (draft && edit) {
        await submitMerchantCatalogDraftEdit(storeId, draft.id, actorId, edit, controller.signal);
      } else {
        await submitMerchantCatalogDraft(storeId, actorId, change, controller.signal);
      }
      await clearAttempt(key, editing, attempt.operationId);
      if (controller.signal.aborted || !visit.current()) return;
      setRecovery({ key, attempt: null });
      setPending(null);
      setName("");
      setPrice("");
      setQuantity("0");
      setMessage(draft ? "حُفظ تعديل المسودة لدى DSH، وبقيت غير منشورة." : "حُفظت مسودة غير منشورة لدى DSH. يلزم استكمال الأهلية قبل البيع.");
      onSaved?.();
      onCreated();
    } catch (error) {
      if (controller.signal.aborted || !visit.current()) return;
      const status = error && typeof error === "object" && "status" in error ? error.status : undefined;
      if (!dispatchedId) {
        setMessage(error instanceof Error && error.message === "MUTATION_RECOVERY_LOCK_UNAVAILABLE"
          ? "تعذر تأمين الاسترداد بين تبويبات المتصفح. استخدم متصفحًا يدعم Web Locks قبل حفظ المسودة."
          : "تعذّر حفظ محاولة الاسترداد. أعد المحاولة.");
      } else if (editing && status === 409 && error && typeof error === "object" &&
        "code" in error && error.code === "CATALOG_DRAFT_VERSION_CONFLICT") {
        // DSH looks up the operation before testing the version. This code
        // confirms there is no committed edit for the submitted operation.
        try {
          await clearAttempt(key, editing, dispatchedId);
          if (controller.signal.aborted || !visit.current()) return;
          setRecovery({ key, attempt: null });
          setPending(null);
          setNeedsRefresh(true);
          setMessage("تغيّرت المسودة لدى DSH. حدّث بياناتها قبل إجراء تعديل آخر.");
        } catch {
          if (visit.current() && !controller.signal.aborted) setMessage("تعذّر تحديث سجل الاسترداد. أعد التأكيد بالمفتاح نفسه.");
        }
      } else if (status === 400 || status === 409) {
        // A conflict is not a successful create; new requests must first
        // reconcile the original operation with its owner.
        setMessage("رفضت DSH هذه العملية أو تعارض معرّفها. تحقّق من سجل المنتجات قبل أي محاولة جديدة.");
      } else if (status === 401 || status === 403) {
        setMessage("انتهت الجلسة أو صلاحية المتجر. لا يمكن تأكيد هذه العملية بهذا الحساب.");
      } else {
        setMessage("نتيجة الكتابة غير مؤكدة. أعد المحاولة بمفتاح العملية نفسه؛ لن يُنشأ معرّف جديد.");
      }
    } finally {
      if (visit.current() && !controller.signal.aborted) {
        inFlight.current = false;
        setSaving(false);
      }
    }
  }
  const recovering = Boolean(recovery?.attempt);
  const editable = !!recovery && !pending && !saving && !needsRefresh;
  const actionLabel = needsRefresh ? "تحديث مسودة الكتالوج" : recovering ? "إعادة تأكيد المسودة" :
    draft ? "حفظ تعديل المسودة" : "حفظ مسودة المنتج";
  const input = { color: theme.color, borderWidth: 1, borderColor: theme.borderColor,
    borderRadius: 10, paddingHorizontal: 12, minHeight: 44, backgroundColor: theme.surface };
  return <View testID={draft ? "merchant-edit-catalog-draft" : "merchant-create-catalog-draft"} style={{ gap: 10,
    padding: 15, borderWidth: 1, borderRadius: 12, borderColor: theme.borderColor }}>
    <Text accessibilityRole="header" style={{ color: theme.color, fontSize: 19, fontWeight: "700" }}>
      {focused ? "تعديل سعر ومخزون المسودة" : draft ? "تعديل مسودة المنتج" : "إضافة منتج كمسودة"}
    </Text>
    <Text style={{ color: theme.colorSecondary }}>
      المسودة محفوظة في DSH فقط؛ لا تظهر للعميل ولا تقبل الطلبات حتى تُستكمل شروط النشر.
    </Text>
    <Text style={{ color: theme.color }}>اسم المنتج</Text>
    {focused ? <Text style={{ color: theme.color, fontWeight: "600" }}>{draft?.name}</Text> :
      <TextInput accessibilityLabel="اسم المنتج" style={input} value={pending?.name ?? name}
        maxLength={160} onChangeText={setName} editable={editable}
        placeholder="مثال: قهوة يمنية" placeholderTextColor={theme.colorSecondary} />}
    <Text style={{ color: theme.color }}>السعر بالريال اليمني</Text>
    <TextInput accessibilityLabel="السعر بالريال اليمني" style={input} value={pending?.priceYer ?? price}
      keyboardType="numeric" onChangeText={setPrice} editable={editable}
      placeholder="1500" placeholderTextColor={theme.colorSecondary} />
    <Text style={{ color: theme.color }}>عدد الوحدات</Text>
    <TextInput accessibilityLabel="عدد الوحدات" style={input}
      value={pending ? String(pending.stockUnits) : quantity}
      keyboardType="number-pad" onChangeText={setQuantity} editable={editable} />
    <Pressable accessibilityRole="button" accessibilityLabel={actionLabel}
      disabled={!recovery || saving || (!needsRefresh && !pending && !valid)}
      onPress={needsRefresh ? () => { if (visit.current()) onCreated(); } : () => void submit()}
      style={{ borderRadius: 10, minHeight: 48, justifyContent: "center",
        paddingHorizontal: 16, backgroundColor: theme.actionBackground, opacity: saving ? 0.6 : 1 }}>
      <Text style={{ color: theme.onAction, fontWeight: "700", textAlign: "center" }}>
        {saving ? "جارٍ التأكيد لدى DSH..." : actionLabel}
      </Text>
    </Pressable>
    {message ? <Text accessibilityRole="alert" style={{
      color: saving || !recovery || recovering || needsRefresh ? theme.warningText : theme.colorSecondary,
    }}>{message}</Text> : null}
  </View>;
}
