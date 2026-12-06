import { bindRouteForeground } from "@bthwani/device-readiness/route-foreground";
import type { CustomerAddress, DeliveryServiceability } from "@bthwani/dsh";
import { createIdentityExpiryClock, identitySessionExpiryMilliseconds } from "@bthwani/identity";
import { useMobileAppearance } from "@bthwani/tamagui-config/appearance";
import { Link, useFocusEffect } from "expo-router";
import { useCallback, useRef, useState } from "react";
import { AppState, Platform, Pressable, Text, View } from "react-native";
import { formatExactYer } from "../../components/format-exact-yer";
import { type CancelEvidenceExpiry, scheduleCustomerEvidenceExpiry } from "../access/presentation-expiry";
import { readVerifiedAddresses, readVerifiedDeliveryServiceability, verifyAddressSession } from "../addresses/address-transport";
import { serviceCityLabel } from "../location/service-city-label";

type Page = {items:CustomerAddress[];next:string|undefined};
export default function DeliveryAddressReview({ actorId, storeId, familyId, onSelectionChange, showFeePreview = true }: Readonly<{
  actorId: string;
  storeId: string;
  familyId?: string | undefined;
  onSelectionChange?: (address: Pick<CustomerAddress, "id" | "version"> | null) => void;
  showFeePreview?: boolean;
}>) {
  const [now] = useState(createIdentityExpiryClock);
  const [page,setPage]=useState<Page|null>(null);
  const [selection,setSelection]=useState<CustomerAddress|null>(null);
  const [result,setResult]=useState<DeliveryServiceability|null>(null);
  const [error,setError]=useState(false);
  const [busy,setBusy]=useState(false);
  const [retry,setRetry]=useState(0);
  const scope=useRef<AbortController|null>(null);
  const request=useRef<AbortController|null>(null);
  const expiry=useRef<CancelEvidenceExpiry|undefined>(undefined);
  const expiresAt=useRef<number|undefined>(undefined);
  const clear=useCallback(()=>{
    scope.current?.abort();scope.current=null;request.current?.abort();request.current=null;
    expiry.current?.();expiry.current=undefined;expiresAt.current=undefined;
    setPage(null);setSelection(null);setResult(null);setBusy(false);setError(false);
    onSelectionChange?.(null);
  },[onSelectionChange]);
  const acceptExpiry=useCallback((deadline:number|null)=>{
    if(deadline===null){clear();setError(true);return false;}
    const limit=Math.min(expiresAt.current??deadline,deadline);
    if(!Number.isFinite(limit)||limit<=now()){clear();setError(true);return false;}
    expiresAt.current=limit;
    expiry.current?.();
    expiry.current=scheduleCustomerEvidenceExpiry(now,limit,()=>{clear();setError(true);},scope.current?.signal);
    return true;
  },[clear,now]);
  const reload=useCallback(()=>{clear();setRetry(v=>v+1);},[clear]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: retry requests a new owner snapshot.
  useFocusEffect(useCallback(()=>{
    clear();
    const controller=new AbortController();scope.current=controller;
    void readVerifiedAddresses(controller.signal,actorId,undefined,familyId).then(value=>{
      if(controller.signal.aborted)return;
      if(value.page.actorId!==actorId||value.familyId!==familyId){clear();setError(true);return;}
      if(!acceptExpiry(value.expiresAt))return;
      setPage({items:value.page.items,next:value.page.nextCursor});
    }).catch(()=>{if(!controller.signal.aborted)setError(true);});
    const timer=setInterval(()=>{
      if(controller.signal.aborted)return;
      void verifyAddressSession(controller.signal,actorId,familyId).then(session=>{
        if(!controller.signal.aborted){if(session.familyId!==familyId){clear();setError(true);return;}acceptExpiry(identitySessionExpiryMilliseconds(session.sessionExpiresAt));}
      }).catch(()=>{
        if(!controller.signal.aborted){clear();setError(true);}
      });
    },15000);
    return ()=>{clearInterval(timer);clear();};
  },[actorId,storeId,familyId,acceptExpiry,clear,retry]));
  useFocusEffect(useCallback(()=>bindRouteForeground(Platform.OS,AppState,foreground=>{
    return {
      sync:()=>{if(foreground()&&!scope.current)reload();},
      hide:clear,
      stop:clear,
    };
  }),[clear,reload]));
  async function select(address:CustomerAddress){
    if(!scope.current||scope.current.signal.aborted||expiresAt.current===undefined)return;
    if(expiresAt.current<=now()){clear();setError(true);return;}
    request.current?.abort();
    const controller=new AbortController();request.current=controller;
    setSelection(address);setResult(null);setError(false);setBusy(true);onSelectionChange?.(null);
    try {
      const {value,expiresAt:verifiedUntil}=await readVerifiedDeliveryServiceability(actorId,storeId,address.id,controller.signal,familyId);
      if(controller.signal.aborted||request.current!==controller)return;
      if(expiresAt.current===undefined||expiresAt.current<=now()||
        value.actorId!==actorId||value.storeId!==storeId||value.addressId!==address.id||
        (value.evidence&&(value.evidence.addressVersion!==address.version||value.evidence.addressCityId!==address.cityId))){clear();setError(true);return;}
      if(!acceptExpiry(verifiedUntil))return;
      setResult(value);
      if(value.evidence)onSelectionChange?.({id:address.id,version:address.version});
    }catch{if(!controller.signal.aborted&&request.current===controller){clear();setError(true);}}
    finally{if(request.current===controller){request.current=null;setBusy(false);}}
  }
  async function more(){
    if(!page?.next||!scope.current||request.current||expiresAt.current===undefined)return;
    if(expiresAt.current<=now()){clear();setError(true);return;}
    const controller=new AbortController();request.current=controller;setBusy(true);
    try {
      const value=await readVerifiedAddresses(controller.signal,actorId,page.next,familyId);
      if(!controller.signal.aborted&&request.current===controller){
        if(value.page.actorId!==actorId||value.familyId!==familyId){clear();setError(true);return;}
        if(!acceptExpiry(value.expiresAt))return;
        setPage({items:[...page.items,...value.page.items],next:value.page.nextCursor});
      }
    }catch{if(!controller.signal.aborted){clear();setError(true);}}
    finally{if(request.current===controller){request.current=null;setBusy(false);}}
  }
  const current = result?.addressId === selection?.id && result?.actorId === actorId && result?.storeId === storeId ? result : null;
  const visible = scope.current !== null && !scope.current.signal.aborted && (expiresAt.current ?? 0) > now();
  return <DeliveryAddressReviewView page={visible?page:null} selection={visible?selection:null} current={visible?current:null}
    error={error} busy={busy} showFeePreview={showFeePreview} select={select} more={more} reload={reload} />;
}

type ReviewViewProps = Readonly<{
  page: Page | null;
  selection: CustomerAddress | null;
  current: DeliveryServiceability | null;
  error: boolean;
  busy: boolean;
  showFeePreview: boolean;
  select: (address: CustomerAddress) => Promise<void>;
  more: () => Promise<void>;
  reload: () => void;
}>;

// Presentation receives only the scope-confirmed current owner result.
function DeliveryAddressReviewView({ page, selection, current, error, busy, showFeePreview, select, more, reload }: ReviewViewProps) {
  const {theme}=useMobileAppearance();
  const action={minHeight:44,padding:10,borderWidth:1,borderColor:theme.borderColor,borderRadius:8,justifyContent:"center" as const};
  return <View testID="checkout-address-review" style={{gap:8}}>
    <Text style={{color:theme.color,fontWeight:"700"}}>عنوان التوصيل — التحقق الجغرافي</Text>
    <Link href="/addresses" style={{color:theme.interactiveText}}>إدارة عناويني</Link>
    {error?<Text accessibilityRole="alert" style={{color:theme.warningText}}>تعذّر التحقق من العنوان. أعد قراءة العناوين.</Text>:null}
    {!page&&!error?<Text accessibilityLiveRegion="polite" style={{color:theme.colorSecondary}}>جارٍ قراءة العناوين الخاصة من DSH.</Text>:null}
    {page?.items.length===0?<Text style={{color:theme.colorSecondary}}>لا توجد عناوين مسجلة.</Text>:null}
    {page?.items.map(address=><Pressable key={address.id} accessibilityRole="button" accessibilityState={{selected:selection?.id===address.id}}
      onPress={()=>void select(address)} style={{...action,backgroundColor:selection?.id===address.id?theme.actionSoft:theme.surface}}>
      <Text style={{color:theme.color}}>{address.label} · {serviceCityLabel(address.cityId)}</Text>
    </Pressable>)}
    {page?.next?<Pressable accessibilityRole="button" disabled={busy} style={action} onPress={()=>void more()}><Text style={{color:theme.interactiveText}}>المزيد من العناوين</Text></Pressable>:null}
    {busy&&selection?<Text accessibilityLiveRegion="polite" style={{color:theme.colorSecondary}}>جارٍ التحقق الجغرافي لدى DSH.</Text>:null}
    {current && selection ? <AddressServiceabilityEvidence current={current} selection={selection} showFeePreview={showFeePreview} /> : null}
    <Pressable accessibilityRole="button" style={action} onPress={reload}><Text style={{color:theme.interactiveText}}>إعادة التحقق من العناوين</Text></Pressable>
    <Text style={{color:theme.colorSecondary}}>تُراجع أهلية التوصيل والرسوم النهائية قبل تأكيد الطلب.</Text>
  </View>;
}

function serviceabilityMessage(current: DeliveryServiceability): string {
  if (current.status === "SERVICEABLE") return "العنوان ضمن النطاق الجغرافي وفق السياسة الحالية.";
  if (current.status !== "UNSERVICEABLE") return "لا تتوفر أدلة كافية لاعتماد نطاق الخدمة.";
  const evidence = current.evidence;
  return evidence && evidence.storeCityId !== evidence.addressCityId
    ? "مدينة المتجر تختلف عن مدينة عنوان التوصيل."
    : "المسافة الجغرافية تتجاوز نطاق المدينة الحالي.";
}

function AddressServiceabilityEvidence({ current, selection, showFeePreview }: Readonly<{
  current: DeliveryServiceability; selection: CustomerAddress; showFeePreview: boolean;
}>) {
  const {theme}=useMobileAppearance();
  const evidence=current.evidence;
  const metres=new Intl.NumberFormat("ar-YE",{maximumFractionDigits:2});
  const fee = showFeePreview && current.status === "SERVICEABLE" ? current.distanceFeeEstimate : undefined;
  return <>
    <Text testID="checkout-address-serviceability" accessibilityLiveRegion="polite"
      style={{color:current.status==="SERVICEABLE"?theme.color:theme.warningText}}>
      {serviceabilityMessage(current)}
    </Text>
    {fee ? <Text testID="checkout-address-distance-fee-estimate" accessibilityLiveRegion="polite" style={{ color: theme.color }}>
      تقدير رسوم المسافة لهذا العنوان: {formatExactYer(fee.feeYer)} ريال يمني (غير قابل للدفع)
    </Text> : null}
    <Link href={{pathname:"/addresses/[id]",params:{id:selection.id}}}
      style={{color:theme.interactiveText}}>تعديل العنوان المحدد</Link>
    {evidence?<View testID="checkout-address-evidence" style={{gap:4}}>
      <Text style={{color:theme.colorSecondary}}>مدينة المتجر: {serviceCityLabel(evidence.storeCityId)} · مدينة العنوان: {serviceCityLabel(evidence.addressCityId)}</Text>
      <Text style={{color:theme.colorSecondary}}>المسافة الجغرافية التقريبية: {metres.format(evidence.distanceMetres)} متر</Text>
      <Text style={{color:theme.colorSecondary}}>نطاق المدينة: {metres.format(evidence.radiusMetres)} متر</Text>
      <Text style={{color:theme.colorSecondary}}>نسخة السياسة: {evidence.policyVersion}</Text>
    </View>:null}
  </>;
}
