import { type MerchantCatalogImportOutcome, type MerchantCatalogImportResult, validMerchantCatalogImportChange } from "@bthwani/dsh";
import { useMobileAppearance } from "@bthwani/expo-experience/appearance";
import { mobileRecoveryStorage as merchantCommandStorage } from "@bthwani/expo-experience/recovery-storage";
import { useLayoutEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { MerchantStoreViewLifetime } from "../access/store-view-lifetime";
import { withMerchantCommandJournal } from "../mutation-recovery/command-journal";
import { type ImportAttempt, parseImportAttempt } from "./catalog-command-recovery";
import { buildImportManifest, type previewCatalogCsv } from "./catalog-import-data";
import { requestCatalogImport } from "./catalog-transport";

type Rows=ReturnType<typeof previewCatalogCsv>;
const reasons:Record<MerchantCatalogImportOutcome["reason"],string>={UPDATED:"تم تعديل المسودة",CREATED:"أُنشئت مسودة غير منشورة",UNSELECTED:"لم يُعتمد أي إجراء",DUPLICATE:"مكرر",INVALID_VALUES:"قيم غير صالحة",AMBIGUOUS_OR_CHANGED:"مطابقة موجودة أو متغيرة",INELIGIBLE:"غير مؤهل",STALE_VERSION_OR_NAME:"تغيرت المسودة",OPERATION_CONFLICT:"تعارض العملية"};
export default function CatalogImportRun({visit,actorId,storeId,rows,sourceSha256,onChanged,blocked,running,beginRun}:Readonly<{
  visit:MerchantStoreViewLifetime;actorId:string;storeId:string;rows:Rows;sourceSha256:string;onChanged?:(()=>void)|undefined;blocked:boolean;running:boolean;beginRun:()=> (()=>void)|null;
}>){
  const {theme}=useMobileAppearance();
  const [recovery,setRecovery]=useState<{key:string;attempt:ImportAttempt|null}|null>(null);
  const [selected,setSelected]=useState<ReadonlySet<number>>(new Set());
  const [result,setResult]=useState<MerchantCatalogImportResult|null>(null);
  const disabled=blocked||running;
  const [message,setMessage]=useState("");
  const active=useRef<AbortController|null>(null);
  const scope=useRef<AbortController|null>(null);
  useLayoutEffect(()=>{
    const controller=visit.request();scope.current=controller;
    if(controller.signal.aborted||!visit.current())return;
    void (async()=>{
      try{
        const key="bthwani.merchant.import."+await merchantCommandStorage.digest(JSON.stringify([actorId,storeId]));
        const attempt=await withMerchantCommandJournal(merchantCommandStorage,key,parseImportAttempt,async journal=>journal.attempt);
        if(controller.signal.aborted||!visit.current())return;
        setRecovery({key,attempt});
        if(attempt)setMessage("توجد دفعة محفوظة. اقرأ نتيجتها أو أعد اختيار الملف نفسه عند الحاجة.");
      }catch{if(visit.current()&&!controller.signal.aborted)setMessage("تعذرت قراءة معرّف دفعة الاستيراد.");}
    })();
    return()=>{controller.abort();active.current?.abort();active.current=null;};
  },[actorId,storeId,visit]);
  const [selectionPage,setSelectionPage]=useState(0);
  const selectionSource=useRef({sourceSha256,rows,selected});
  useLayoutEffect(()=>{
    if(selectionSource.current.sourceSha256!==sourceSha256||selectionSource.current.rows!==rows){
      setSelected(new Set());setSelectionPage(0);
    }
    selectionSource.current={sourceSha256,rows,selected};
  },[sourceSha256,rows,selected]);
  const existingDrafts=rows.filter(r=>r.editableDraft);
  const newDraftCandidates=rows.filter(r=>r.reason==="owner-review"&&!r.editableDraft&&!r.match);
  const eligible=[...existingDrafts,...newDraftCandidates].sort((a,b)=>a.row-b.row);
  const selectedCount=eligible.filter(r=>selected.has(r.row)).length;
  const manifest=buildImportManifest(rows,sourceSha256,selected);
  const manifestAdmitted=rows.length>0&&validMerchantCatalogImportChange(manifest);
  const canStart=selectionSource.current.sourceSha256===sourceSha256&&selectionSource.current.rows===rows&&selectedCount>0&&manifestAdmitted;
  const currentStart=()=>canStart&&selectionSource.current.sourceSha256===sourceSha256&&
    selectionSource.current.rows===rows&&selectionSource.current.selected===selected;
  async function execute(action:"start"|"read"|"advance"|"finish",offset=0){
    if(!visit.current()||!recovery||active.current||!scope.current||scope.current.signal.aborted||(action==="start"&&!currentStart()))return;
    if(blocked)return;
    const release=beginRun();
    if(!release)return;
    const controller=visit.request();if(controller.signal.aborted){release();return;}active.current=controller;
    const signal=controller.signal;
    const check=()=>{signal.throwIfAborted();if(!visit.current())throw new Error("STORE_VIEW_RETIRED");};
    setMessage("");
    try{
      const attempt=recovery.attempt;
      const key=recovery.key;
      if(action==="start"){
        const fingerprint=await merchantCommandStorage.digest(JSON.stringify(manifest));
        if(!currentStart())return;
        const confirmed=await withMerchantCommandJournal(merchantCommandStorage,key,parseImportAttempt,async journal=>{
          check();
          const previous=journal.attempt;
          check();
          if(!currentStart())throw new Error("SELECTION_CHANGED");
          if(previous&&previous.fingerprint!==fingerprint)throw new Error("MANIFEST_CHANGED");
          if(recovery.attempt&&(previous?.runId!==recovery.attempt.runId||previous.fingerprint!==recovery.attempt.fingerprint))throw new Error("RECOVERY_CHANGED");
          const registered=previous??{runId:merchantCommandStorage.randomUUID(),fingerprint};
          if(!previous){
            await journal.replace(registered);
            if(!signal.aborted)setRecovery({key,attempt:registered});
            // This new attempt has not reached DSH. Only its creator may
            // discard it, under the same lock, before any owner dispatch.
            if(signal.aborted||!currentStart()){
              await journal.replace(null);
              if(!signal.aborted)setRecovery({key,attempt:null});
              check();
              throw new Error("SELECTION_CHANGED");
            }
          }
          check();
          if(!currentStart())throw new Error("SELECTION_CHANGED");
          setRecovery({key,attempt:registered});
          await journal.confirm();
          check();
          if(!currentStart())throw new Error("SELECTION_CHANGED");
          return requestCatalogImport(actorId,storeId,registered.runId,"PUT",signal,manifest,0,visit.session);
        });
        check();setResult(confirmed);
        setMessage("أكد DSH تسجيل الدفعة. اختر تنفيذ الصفوف المعتمدة.");
      }else if(attempt){
        await withMerchantCommandJournal(merchantCommandStorage,key,parseImportAttempt,async journal=>{
          check();
          const stored=journal.attempt;
          check();
          if(stored?.runId!==attempt.runId||stored.fingerprint!==attempt.fingerprint)throw new Error("RECOVERY_CHANGED");
          if(action==="finish"){
            const current=await requestCatalogImport(actorId,storeId,attempt.runId,"GET",signal,undefined,0,visit.session);
            check();
            if(current.processed!==current.total)throw new Error("INCOMPLETE");
            await journal.replace(null);
            check();setRecovery({key,attempt:null});setResult(null);setSelected(new Set());
            setMessage("تم إغلاق متابعة الدفعة المكتملة. أعد التحقق من الملف أو اختر ملفًا قبل أي تعديل آخر.");onChanged?.();
          }else if(action==="read"){
            const current=await requestCatalogImport(actorId,storeId,attempt.runId,"GET",signal,undefined,offset,visit.session);
            check();setResult(current);
          }else{
            // Hold the same recovery claim during resume and completion.
            // A competing tab cannot retire the attempt between read and write.
            let current=await requestCatalogImport(actorId,storeId,attempt.runId,"GET",signal,undefined,0,visit.session);
            check();setResult(current);
            while(current.processed<current.total){
              await journal.confirm();
              check();
              const next=await requestCatalogImport(actorId,storeId,attempt.runId,"PATCH",signal,undefined,0,visit.session);
              check();
              if(next.total!==current.total||next.sourceSha256!==current.sourceSha256||next.processed<=current.processed||next.accepted<current.accepted||next.held<current.held||next.failed<current.failed)throw new Error("PROGRESS_INVALID");
              current=next;setResult(current);
            }
            setMessage("اكتملت معالجة الدفعة لدى DSH. راجع النتائج؛ الصفوف المحجوزة لم تُعدّل.");onChanged?.();
          }
        });
      }
    }catch(error){
      if(signal.aborted||!visit.current())return;
      const code=error instanceof Error?error.message:"";
      if(code!=="MUTATION_RECOVERY_LOCK_UNAVAILABLE")setResult(null);
      setMessage(code==="MUTATION_RECOVERY_LOCK_UNAVAILABLE"?"تعذر تأمين الاسترداد بين تبويبات المتصفح. استخدم متصفحًا يدعم Web Locks قبل تعديل الدفعة.":code==="MANIFEST_CHANGED"?"الملف أو الاختيارات لا تطابق المحاولة المحفوظة. أعد اختيار القيم نفسها أو اقرأ الدفعة الموجودة.":
        code==="SELECTION_CHANGED"?"تغيرت المعاينة أو الاختيارات. راجعها وأكد الدفعة الحالية.":
        code==="RECOVERY_CHANGED"?"تغيرت متابعة الدفعة في نافذة أخرى. أعد فتح الكتالوج.":
        "تعذر التأكيد لدى DSH. معرّف الدفعة محفوظ؛ اقرأ حالتها قبل إعادة التنفيذ.");
    }finally{controller.abort();if(active.current===controller)active.current=null;release();}
  }
  const button={minHeight:44,borderWidth:1,borderColor:theme.borderColor,borderRadius:10,padding:10};
  return <View testID="merchant-catalog-import-run" style={{gap:8}}>
    <Text style={{color:theme.color,fontWeight:"700"}}>دفعة تعديل أو إنشاء مسودات الكتالوج</Text>
    {rows.length>0&&!result?<View style={{gap:6}}>
      <Text style={{color:theme.colorSecondary}}>اختر تعديل مسودة مطابقة أو إنشاء مسودة متجر غير منشورة من صف جديد. المحدد الآن {selectedCount} من {eligible.length}. تبقى المسودات الجديدة غير منشورة وغير متاحة للطلب.</Text>
      <Pressable accessibilityRole="button" disabled={disabled||existingDrafts.length===0} style={button} onPress={()=>{if(!disabled&&!active.current)setSelected(new Set(existingDrafts.map(r=>r.row)));}}><Text style={{color:theme.interactiveText}}>تحديد جميع تعديلات المسودات المطابقة</Text></Pressable>
      <Pressable accessibilityRole="button" disabled={disabled} style={button} onPress={()=>{if(!disabled&&!active.current)setSelected(new Set());}}><Text style={{color:theme.interactiveText}}>إلغاء تحديد الكل</Text></Pressable>
      {eligible.slice(selectionPage*25,(selectionPage+1)*25).map(row=>
        <Pressable key={row.row} accessibilityRole="checkbox" accessibilityLabel={row.editableDraft?`تعديل المسودة من السجل ${row.row}`:`إنشاء مسودة غير منشورة من السجل ${row.row}`}
          accessibilityState={{checked:selected.has(row.row),disabled:disabled}} disabled={disabled} style={button}
          onPress={()=>{if(!disabled&&!active.current)setSelected(previous=>{const next=new Set(previous);if(next.has(row.row))next.delete(row.row);else next.add(row.row);return next;});}}>
          <Text style={{color:theme.color}}>{selected.has(row.row)?(row.editableDraft?"محدد للتعديل":"محدد للإنشاء"):(row.editableDraft?"غير محدد للتعديل":"غير محدد للإنشاء")} · {row.row} · {row.name}</Text>
          {row.editableDraft ? <Text style={{color:theme.colorSecondary}}>السعر: {row.editableDraft.priceYer} ← {row.priceYer} · المخزون: {row.editableDraft.stockUnits} ← {row.stockUnits}</Text> :
            <Text style={{color:theme.colorSecondary}}>السعر: {row.priceYer} ريال يمني · المخزون: {row.stockUnits} · ينشئ DSH مسودة خاصة بهذا المتجر غير منشورة بعد إعادة فحص الاسم في المتجر والكتالوج المشترك.</Text>}
        </Pressable>)}
      {eligible.length>25?<View style={{flexDirection:"row",gap:8,flexWrap:"wrap"}}>
        <Pressable accessibilityRole="button" disabled={disabled||selectionPage===0} onPress={()=>setSelectionPage(p=>Math.max(0,p-1))} style={button}><Text style={{color:theme.interactiveText}}>المسودات السابقة</Text></Pressable>
        <Pressable accessibilityRole="button" disabled={disabled||(selectionPage+1)*25>=eligible.length} onPress={()=>setSelectionPage(p=>p+1)} style={button}><Text style={{color:theme.interactiveText}}>المسودات التالية</Text></Pressable>
      </View>:null}
      {!manifestAdmitted?<Text accessibilityRole="alert" style={{color:theme.warningText}}>بيان هذه الدفعة يتجاوز حدود DSH أو لا يطابق عقد الاستيراد. قلّل الاختيارات أو قسّم ملف CSV أو XLSX إلى دفعات أصغر. يمكنك تعديل المسودات فرديًا من المعاينة.</Text>:null}
      <Pressable accessibilityRole="button" disabled={disabled||!recovery||!canStart} style={button} onPress={()=>void execute("start")}><Text style={{color:theme.interactiveText}}>اعتماد وتسجيل الدفعة المحددة</Text></Pressable>
    </View>:null}
    {recovery?.attempt?<View style={{gap:6}}>
      <Text selectable style={{color:theme.colorSecondary}}>معرّف الدفعة: {recovery.attempt.runId}</Text>
      <Pressable accessibilityRole="button" disabled={disabled} style={button} onPress={()=>void execute("read")}><Text style={{color:theme.interactiveText}}>قراءة حالة الدفعة</Text></Pressable>
      <Pressable accessibilityRole="button" disabled={disabled||!result||result.processed===result.total} style={button} onPress={()=>void execute("advance")}><Text style={{color:theme.interactiveText}}>تنفيذ أو استكمال الدفعة</Text></Pressable>
    </View>:null}
    {result?<View style={{gap:6}}>
      <Text accessibilityLiveRegion="polite" style={{color:theme.color}}>تمت معالجة {result.processed} من {result.total}</Text>
      <Text style={{color:theme.colorSecondary}}>المعدّلة: {result.accepted} · الموقوفة دون تعديل: {result.held} · الفاشلة: {result.failed} · المتبقية: {result.total-result.processed}</Text>
      {result.outcomes.map(o=><Text key={o.row} style={{color:theme.colorSecondary}}>السجل {o.row}: {reasons[o.reason]}{o.resultVersion?" · نسخة "+o.resultVersion:""}</Text>)}
      <Pressable accessibilityRole="button" disabled={disabled||result.offset===0} style={button} onPress={()=>void execute("read",Math.max(0,result.offset-25))}><Text style={{color:theme.interactiveText}}>نتائج سابقة</Text></Pressable>
      <Pressable accessibilityRole="button" disabled={disabled||result.offset+result.outcomes.length>=result.processed} style={button} onPress={()=>void execute("read",result.offset+result.outcomes.length)}><Text style={{color:theme.interactiveText}}>نتائج تالية</Text></Pressable>
      <Pressable accessibilityRole="button" disabled={disabled||result.processed!==result.total} style={button} onPress={()=>void execute("finish")}><Text style={{color:theme.interactiveText}}>إنهاء متابعة الدفعة</Text></Pressable>
    </View>:null}
    {running?<Text accessibilityLiveRegion="polite" style={{color:theme.colorSecondary}}>جارٍ التأكيد لدى DSH...</Text>:null}
    {message?<Text accessibilityRole="alert" style={{color:theme.colorSecondary}}>{message}</Text>:null}
  </View>;
}
