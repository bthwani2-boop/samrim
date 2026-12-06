import { type MerchantCatalogDraftChange, type MerchantCatalogDraftEditChange, type MerchantCatalogOffer, type MerchantSharedCatalogVariant, type MerchantSharedOfferChange, normalizeMerchantCatalogDraftName, prepareMerchantSharedOffer, validMerchantCatalogDraft, validMerchantCatalogDraftEdit } from "@bthwani/dsh";
import { useMobileAppearance } from "@bthwani/tamagui-config/appearance";
import * as Crypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import { useEffect, useRef, useState } from "react";
import { Platform, Pressable, Text, TextInput, View } from "react-native";
import { withNativeMerchantCommand } from "../mutation-recovery/native-command-exclusion";
import { canSettleDraftConflict, type DraftAttempt, type DraftMode, draftRecoveryPayload, draftRecoveryScope, parseDraftAttempt } from "./catalog-draft-recovery";
import { submitMerchantCatalogDraft, submitMerchantCatalogDraftEdit, submitMerchantSharedOffer } from "./catalog-transport";
import type { CatalogVisit } from "./catalog-visit";
import MerchantSharedCatalogPicker from "./merchant-shared-catalog-picker";

async function lockCommand<T>(key: string, action: () => Promise<T>): Promise<T> {
  if (Platform.OS !== "web") return withNativeMerchantCommand(Platform.OS, key, action);
  if (!navigator.locks) throw Error("MUTATION_RECOVERY_LOCK_UNAVAILABLE");
  return navigator.locks.request(key, action);
}
// An uncertain write retains the ORIGINAL payload and operationId. Never
// construct a fresh id until the previous outcome has been confirmed.
const digits = (value: string) => value.replace(/[٠-٩۰-۹]/g, char => String(char.charCodeAt(0) & 15));
async function readAttempt(key: string, mode: DraftMode): Promise<DraftAttempt | null> {
  return parseDraftAttempt(await (Platform.OS === "web" ? window.localStorage.getItem(key) : SecureStore.getItemAsync(key, { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY })), mode);
}

async function writeAttempt(key: string, record: DraftAttempt | null) {
  if (record) await (Platform.OS === "web" ? window.localStorage.setItem(key, JSON.stringify(record)) : SecureStore.setItemAsync(key, JSON.stringify(record), { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY }));
  else await (Platform.OS === "web" ? window.localStorage.removeItem(key) : SecureStore.deleteItemAsync(key, { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY }));
}

function clearAttempt(key: string, mode: DraftMode, operationId: string) {
  return lockCommand(key, async () => {
    const stored = await readAttempt(key, mode);
    if (stored?.operationId === operationId) await writeAttempt(key, null);
  });
}

export default function MerchantCatalogDraftForm({ visit, actorId, storeId, onCreated, draft, shared = false, priceStockOnly = false, initialPriceStock, onSaved }: Readonly<{
  visit: CatalogVisit; actorId: string; storeId: string; onCreated: () => void;
  draft?: MerchantCatalogOffer;
  shared?: boolean;
  priceStockOnly?: boolean;
  initialPriceStock?: Readonly<{ priceYer: string; stockUnits: number }>;
  onSaved?: () => void;
}>) {
  const { theme } = useMobileAppearance();
  const focused = priceStockOnly && !!draft;
  const mode: DraftMode = shared ? "shared" : draft ? "edit" : "private";
  const [sharedSelection, setSharedSelection] = useState<MerchantSharedCatalogVariant | null>(null);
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
    setSharedSelection(null);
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
          await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, draftRecoveryScope(actorId, storeId, mode, draft?.id));
        const attempt = await readAttempt(key, mode);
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
  }, [actorId, storeId, draft?.id, draft?.draftVersion, focused, mode, initialPriceStock?.priceYer, initialPriceStock?.stockUnits, visit]);
  const rawStock = digits(quantity).trim();
  const normalizedPrice = digits(price).trim();
  const parsedStock = /^[0-9]{1,10}$/.test(rawStock) ? Number(rawStock) : -1;
  const proposed: MerchantCatalogDraftChange = {
    operationId: "preview-draft-0001", name: shared ? name : focused && draft ? draft.name : normalizeMerchantCatalogDraftName(name),
    priceYer: normalizedPrice, stockUnits: parsedStock,
  };
  const proposedEdit = draft ? { ...proposed, expectedVersion: draft.draftVersion } : null;
  const selectedVariant = recovery?.attempt?.variantId ?? sharedSelection?.variantId;
  const proposedShared: MerchantSharedOfferChange | null = shared && selectedVariant ? { ...proposed, variantId: selectedVariant } : null;
  let valid = proposedEdit ? validMerchantCatalogDraftEdit(proposedEdit) : validMerchantCatalogDraft(proposed);
  if (shared) {
    try { valid = !!proposedShared && Boolean(prepareMerchantSharedOffer(proposedShared)); }
    catch { valid = false; }
  }
  async function submit() {
    if ((priceStockOnly && !draft) || (shared && (draft || !selectedVariant))) return;
    if (!visit.current() || !actorId || !storeId || !recovery || needsRefresh || inFlight.current || session.current?.signal.aborted ||
      (!pending && !valid)) return;
    if (draft && (draft.productScope === "SHARED" || draft.storeId !== storeId || draft.published || draft.available ||
      draft.productActive || draft.variantSellable || draft.requiredAttributesValid)) return;
    const controller = session.current;
    if (!controller) return;
    const values = pending ?? proposed;
    const { key } = recovery;
    inFlight.current = true;
    setSaving(true);
    setMessage("");
    let dispatchedId: string | undefined;
    try {
      const claim = await lockCommand(key, async () => {
        if (!visit.current() || controller.signal.aborted) return null;
        const stored = await readAttempt(key, mode);
        const expectedVersion = stored?.expectedVersion ?? proposedEdit?.expectedVersion ?? null;
        const fingerprintFor = (candidate: string) => Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, draftRecoveryPayload(mode, candidate, values.priceYer, values.stockUnits, expectedVersion, selectedVariant));
        const fingerprint = await fingerprintFor(values.name);
        if (controller.signal.aborted || !visit.current()) return null;
        // If another tab already cleared our restored attempt, refresh the
        // catalogue instead of issuing a new ID for the same uncertain write.
        if (recovery.attempt && stored?.operationId !== recovery.attempt.operationId) {
          return { attempt: stored, matchedName: null };
        }
        if (stored) {
          if (shared && stored.variantId !== selectedVariant) return { attempt: stored, matchedName: null };
          if (stored.fingerprint === fingerprint) return { attempt: stored, matchedName: values.name };
          // Existing recovery records may have been fingerprinted with JavaScript trim.
          const previousName = !shared && !pending && !focused ? name.trim() : values.name;
          const matchesPrevious = previousName !== values.name && await fingerprintFor(previousName) === stored.fingerprint;
          return { attempt: stored, matchedName: matchesPrevious ? previousName : null };
        }
        const attempt: DraftAttempt = { operationId: Crypto.randomUUID(), fingerprint, expectedVersion,
          ...(shared && selectedVariant ? { variantId: selectedVariant } : {}) };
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
      if (shared) {
        if (!attempt.variantId) throw new Error("Invalid shared draft recovery");
        await submitMerchantSharedOffer(storeId, actorId, { ...change, variantId: attempt.variantId }, controller.signal, visit.session);
      } else if (draft && edit) {
        await submitMerchantCatalogDraftEdit(storeId, draft.id, actorId, edit, controller.signal, visit.session);
      } else {
        await submitMerchantCatalogDraft(storeId, actorId, change, controller.signal, visit.session);
      }
      await clearAttempt(key, mode, attempt.operationId);
      if (controller.signal.aborted || !visit.current()) return;
      setRecovery({ key, attempt: null });
      setPending(null);
      setName("");
      setSharedSelection(null);
      setPrice("");
      setQuantity("0");
      setMessage(shared ? "حُفظ عرض المتجر المرتبط بالمتغير المشترك لدى DSH، وبقي غير منشور." :
        draft ? "حُفظ تعديل المسودة لدى DSH، وبقيت غير منشورة." : "حُفظت مسودة غير منشورة لدى DSH. يلزم استكمال الأهلية قبل البيع.");
      onSaved?.();
      onCreated();
    } catch (error) {
      if (controller.signal.aborted || !visit.current()) return;
      const status = error && typeof error === "object" && "status" in error ? error.status : undefined;
      if (!dispatchedId) {
        setMessage(error instanceof Error && error.message === "MUTATION_RECOVERY_LOCK_UNAVAILABLE"
          ? "تعذر تأمين الاسترداد بين تبويبات المتصفح. استخدم متصفحًا يدعم Web Locks قبل حفظ المسودة."
          : "تعذّر حفظ محاولة الاسترداد. أعد المحاولة.");
      } else if (error && typeof error === "object" && "code" in error &&
        canSettleDraftConflict(mode, status, error.code)) {
        // DSH looks up the operation before testing the version. This code
        // confirms there is no committed edit for the submitted operation.
        try {
          await clearAttempt(key, mode, dispatchedId);
          if (controller.signal.aborted || !visit.current()) return;
          setRecovery({ key, attempt: null });
          setPending(null);
          if (shared) {
            setSharedSelection(null);
            setName("");
            setMessage("تغيّر المتغير المشترك أو أصبح له عرض في المتجر. اختر متغيرًا مؤهلًا من جديد.");
            onCreated();
          } else {
            setNeedsRefresh(true);
            setMessage("تغيّرت المسودة لدى DSH. حدّث بياناتها قبل إجراء تعديل آخر.");
          }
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
    shared ? "إنشاء عرض للمتغير المشترك" : draft ? "حفظ تعديل المسودة" : "حفظ مسودة المنتج";
  const input = { color: theme.color, borderWidth: 1, borderColor: theme.borderColor,
    borderRadius: 10, paddingHorizontal: 12, minHeight: 44, backgroundColor: theme.surface };
  return <View testID={shared ? "merchant-attach-shared-offer" : draft ? "merchant-edit-catalog-draft" : "merchant-create-catalog-draft"} style={{ gap: 10,
    padding: 15, borderWidth: 1, borderRadius: 12, borderColor: theme.borderColor }}>
    <Text accessibilityRole="header" style={{ color: theme.color, fontSize: 19, fontWeight: "700" }}>
      {shared ? "إضافة عرض من الكتالوج المركزي" : focused ? "تعديل سعر ومخزون المسودة" : draft ? "تعديل مسودة المنتج" : "إضافة منتج كمسودة"}
    </Text>
    <Text style={{ color: theme.colorSecondary }}>
      المسودة محفوظة في DSH فقط؛ لا تظهر للعميل ولا تقبل الطلبات حتى تُستكمل شروط النشر.
    </Text>
    {shared && recovery && !recovering ? <MerchantSharedCatalogPicker visit={visit} actorId={actorId} storeId={storeId}
      {...(sharedSelection ? { selectedId: sharedSelection.variantId } : {})} disabled={!editable}
      onSelect={variant => {
        if (!visit.current() || inFlight.current || recovery.attempt || variant.offerId !== null) return;
        setSharedSelection(variant);
        setName(variant.name);
      }} /> : null}
    {shared && selectedVariant ? <Text style={{ color: theme.colorSecondary }}>المتغير المحدد: {selectedVariant}</Text> : null}
    <Text style={{ color: theme.color }}>اسم المنتج</Text>
    {shared && !recovering ? <Text style={{ color: theme.color, fontWeight: "600" }}>{sharedSelection?.name ?? "اختر متغيرًا مشتركًا"}</Text> :
      focused ? <Text style={{ color: theme.color, fontWeight: "600" }}>{draft?.name}</Text> :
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
      disabled={!recovery || saving || (shared && !selectedVariant) || (!needsRefresh && !pending && !valid)}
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
