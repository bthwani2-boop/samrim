import { bindRouteForeground } from "@bthwani/device-readiness/route-foreground";
import { type CustomerAddress, type CustomerAddressChange, DshPublicError, isCustomerAddressId, normalizeCustomerAddressChange } from "@bthwani/dsh";
import { identitySessionExpiryMilliseconds } from "@bthwani/identity";
import { useMobileAppearance } from "@bthwani/tamagui-config/appearance";
import * as Crypto from "expo-crypto";
import { randomUUID } from "expo-crypto";
import { Link, useFocusEffect, useLocalSearchParams } from "expo-router";
import * as SecureStore from "expo-secure-store";
import { useCallback, useEffect, useRef, useState } from "react";
import { AppState, Platform, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { customerOwnerConfiguration } from "../access/owner-configuration";
import ServiceCityScope from "../location/service-city-scope";
import { serviceCityLabel } from "../location/serviceability";
import { withNativeCustomerJournal } from "../mutation-recovery/recovery-core";
import AddressEditor from "./address-editor";
import { parseDraftCoordinates } from "./address-location-selection";
import { createAddressRecovery } from "./address-recovery";
import { readVerifiedAddress, readVerifiedAddresses, verifyAddressSession, writeVerifiedAddress } from "./address-transport";

const recoveryPort = {
  read: async (key: string) => Platform.OS === "web" ? window.localStorage.getItem(key) : SecureStore.getItemAsync(key, { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY }),
  write: async (key: string, value: string) => { await (Platform.OS === "web" ? window.localStorage.setItem(key, value) : SecureStore.setItemAsync(key, value, { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY })); },
  remove: async (key: string) => { await (Platform.OS === "web" ? window.localStorage.removeItem(key) : SecureStore.deleteItemAsync(key, { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY })); },
  lock: async <T,>(key: string, signal: AbortSignal, action: () => Promise<T>): Promise<T> => {
    if (Platform.OS !== "web") return withNativeCustomerJournal(Platform.OS, key, signal, action);
    if (!navigator.locks) throw Error("MUTATION_RECOVERY_LOCK_UNAVAILABLE");
    return navigator.locks.request(key, { signal }, () => { signal.throwIfAborted(); return action(); });
  },
  digest: (value: string) => Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, value),
  randomUUID: Crypto.randomUUID,
};

const recoverAddress = createAddressRecovery(recoveryPort, {
  read: async (actor, id, signal, familyId) => {
    try {
      return { kind: "found", ...await readVerifiedAddress(signal, actor, id, familyId) };
    } catch (error) {
      if (!(error instanceof DshPublicError) || error.status !== 404 || error.code !== "ADDRESS_NOT_FOUND") throw error;
      const session = await verifyAddressSession(signal, actor, familyId);
      const expiresAt = identitySessionExpiryMilliseconds(session.sessionExpiresAt);
      if (expiresAt === null) throw new DshPublicError(503,"OWNER_UNAVAILABLE");
      return { kind: "missing", expiresAt };
    }
  },
  write: writeVerifiedAddress,
});

type Draft = { id:string; expectedVersion:number; cityId:string; label:string; details:string; latitude:string; longitude:string };
type ReadState = {actor:string;familyId:string|undefined;items:CustomerAddress[];next?:string|undefined};
type Pending = {id:string;expectedVersion:number};
type Retained = {actor:string;familyId:string|undefined;routeId:string|undefined;draft:Draft};
const toDraft = (a:CustomerAddress):Draft => ({id:a.id,expectedVersion:a.version,cityId:a.cityId,label:a.label,details:a.details,
  latitude:String(a.latitude),longitude:String(a.longitude)});
const fresh = (id = `addr-${randomUUID().replaceAll("-","")}`, expectedVersion = 0):Draft =>
  ({id,expectedVersion,cityId:"",label:"",details:"",latitude:"",longitude:""});
function toChange(d:Draft):CustomerAddressChange|undefined {
  const pin = parseDraftCoordinates(d.latitude,d.longitude);
  if (!pin) return undefined;
  return normalizeCustomerAddressChange({
    cityId:d.cityId,label:d.label,details:d.details,
    ...pin,expectedVersion:d.expectedVersion,
  });
}
export default function AddressesScreen() {
  const { theme }=useMobileAppearance();
  const {id}=useLocalSearchParams<{id?:string}>();
  const [view,setView]=useState<ReadState|null>(null);
  const [draft,setDraft]=useState<Draft|null>(null);
  const [pending,setPending]=useState<Pending|null>(null);
  const [recoveryBlocked,setRecoveryBlocked]=useState(false);
  const notice=useRef<{actor:string;familyId:string|undefined;message:string}|null>(null);
  const [message,setMessage]=useState("");
  const [retry,setRetry]=useState(0);
  const [busy,setBusy]=useState(false);
  const [map,setMap]=useState(false);
  const active=useRef<AbortController|null>(null);
  const scope=useRef<AbortController|null>(null);
  const expires=useRef<ReturnType<typeof setTimeout>|undefined>(undefined);
  const deadline=useRef(0);
  const retained=useRef<Retained|null>(null);
  const discardOnDenial=useCallback((error:unknown)=>{
    if(error instanceof DshPublicError&&[401,403].includes(error.status))retained.current=null;
  },[]);
  const clear=useCallback(()=>{
    scope.current?.abort();scope.current=null;active.current?.abort();active.current=null;
    clearTimeout(expires.current);deadline.current=0;setView(null);setDraft(null);setPending(null);setRecoveryBlocked(false);setMap(false);setBusy(false);
  },[]);
  const reload=useCallback(()=>{clear();setRetry(v=>v+1);},[clear]);
  const admitExpiry=useCallback((controller:AbortController,expiresAt:number|null)=>{
    controller.signal.throwIfAborted();
    if(expiresAt===null)throw new DshPublicError(503,"OWNER_UNAVAILABLE");
    const limit=deadline.current===0?expiresAt:Math.min(deadline.current,expiresAt);
    if(scope.current!==controller||!Number.isFinite(limit)||limit<=Date.now()){
      throw new DshPublicError(503,"OWNER_UNAVAILABLE");
    }
    deadline.current=limit;
    clearTimeout(expires.current);
    expires.current=setTimeout(()=>{
      if(scope.current===controller)reload();
    },Math.min(2147483647,Math.max(0,limit-Date.now())));
  },[reload]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: retry deliberately refreshes private owner state.
  useFocusEffect(useCallback(()=>{
    clear();setMessage("");
    if(retained.current?.routeId!==id)retained.current=null;
    const controller=new AbortController();
    scope.current=controller;
    void (async()=>{
      let result=await readVerifiedAddresses(controller.signal);
      admitExpiry(controller,result.expiresAt);
      const actor=result.page.actorId;
      const familyId=result.familyId;
      const previousNotice=notice.current?.actor===actor&&notice.current.familyId===familyId?notice.current.message:"";
      notice.current=null;
      setMessage(previousNotice);
      if(retained.current&&(retained.current.actor!==actor||retained.current.familyId!==familyId))retained.current=null;
      const find=async(addressId:string)=>{
        const known=result.page.items.find(address=>address.id===addressId);
        if(known)return known;
        try{
          const lookup=await readVerifiedAddress(controller.signal,actor,addressId,familyId);
          admitExpiry(controller,lookup.expiresAt);
          return lookup.address;
        }catch(error){
          if(!(error instanceof DshPublicError)||error.status!==404)throw error;
          const session=await verifyAddressSession(controller.signal,actor,familyId);
          admitExpiry(controller,identitySessionExpiryMilliseconds(session.sessionExpiresAt));
          return undefined;
        }
      };
      const recovery=await recoverAddress(actor,undefined,controller.signal,familyId);
      admitExpiry(controller,"expiresAt" in recovery?recovery.expiresAt:deadline.current);
      if(recovery.kind==="confirmed"||recovery.kind==="conflict"){
        retained.current=null;
        setMessage(recovery.kind==="confirmed"?"تم التحقق من حفظ العنوان لدى DSH.":"تغيّر العنوان لدى DSH؛ لم يثبت حفظ العملية السابقة.");
        result=await readVerifiedAddresses(controller.signal,actor,undefined,familyId);
        admitExpiry(controller,result.expiresAt);
      }
      if(recovery.kind==="retry"){
        const pendingScope=recovery.scope;
        const saved=retained.current;
        const owner=await find(pendingScope.id);
        const restored=saved?.draft.id===pendingScope.id&&saved.draft.expectedVersion===pendingScope.expectedVersion
          ?saved.draft:owner?.version===pendingScope.expectedVersion?toDraft(owner):fresh(pendingScope.id,pendingScope.expectedVersion);
        admitExpiry(controller,deadline.current);
        retained.current={actor,familyId,routeId:id,draft:restored};
        setDraft(restored);setPending(pendingScope);
        setMessage([previousNotice,"نتيجة حفظ سابق غير مؤكدة. أعد إدخال البيانات نفسها ثم أعد الحفظ، أو حدّث العناوين للتحقق من DSH."].filter(Boolean).join(" "));
      }else if(recovery.kind==="no-attempt"||recovery.kind==="confirmed"||recovery.kind==="conflict"){
        const selected=typeof id==="string"&&isCustomerAddressId(id)?await find(id):undefined;
        const saved=retained.current;
        if(saved){
          const owner=saved.draft.id===id?selected:await find(saved.draft.id);
          admitExpiry(controller,deadline.current);
          if(owner?owner.version===saved.draft.expectedVersion:saved.draft.expectedVersion===0){
            setDraft(saved.draft);
          }else{
            retained.current=null;
            setMessage("تغيّر العنوان لدى DSH؛ أعد إدخال التعديلات على النسخة الحالية.");
          }
        }
        if(!retained.current&&selected)setDraft(toDraft(selected));
        if(id!==undefined&&!selected&&recovery.kind==="no-attempt")setMessage("هذا العنوان غير متاح في حسابك.");
      }else{
        // Recovery may have observed a revoked or switched session. Keep the
        // independent read surface only after renewed Identity verification.
        const session=await verifyAddressSession(controller.signal,actor,familyId);
        admitExpiry(controller,identitySessionExpiryMilliseconds(session.sessionExpiresAt));
        setRecoveryBlocked(true);
        setMessage("تعذّر التحقق من استرداد الحفظ السابق. لا يمكن إرسال عملية جديدة قبل التحقق.");
      }
      admitExpiry(controller,deadline.current);
      setView({actor,familyId,items:result.page.items,next:result.page.nextCursor});
    })().catch(error=>{
      if(!controller.signal.aborted){discardOnDenial(error);clear();setMessage("تعذّر التحقق من عناوين حسابك. تحقق من الدخول والاتصال ثم أعد المحاولة.");}
    });
    return clear;
  },[clear,retry,id,discardOnDenial,admitExpiry]));
  useFocusEffect(useCallback(()=>bindRouteForeground(Platform.OS,AppState,foreground=>{
    return {
      sync:()=>{if(foreground()&&!scope.current)reload();},
      hide:clear,
      stop:clear,
    };
  }),[clear,reload]));
  useEffect(()=>{
    if(!view)return;
    const controller=scope.current;
    if(!controller)return;
    let checking=false;
    const timer=setInterval(()=>{
      if(checking||active.current||controller.signal.aborted)return;
      checking=true;
      void verifyAddressSession(controller.signal,view.actor,view.familyId).then(session=>{admitExpiry(controller,identitySessionExpiryMilliseconds(session.sessionExpiresAt));}).catch(error=>{
        if(!controller.signal.aborted){discardOnDenial(error);clear();setMessage("تعذّر التحقق من الجلسة. أعد التحقق من الحساب.");}
      }).finally(()=>{checking=false;});
    },15000);
    return ()=>clearInterval(timer);
  },[view,clear,discardOnDenial,admitExpiry]);
  function currentScope(){
    const controller=scope.current;
    if(!view||!controller||controller.signal.aborted)return null;
    if(deadline.current<=Date.now()){reload();return null;}
    return controller;
  }
  function updateDraft(update:(old:Draft|null)=>Draft|null){
    if(!view||!currentScope()||active.current||recoveryBlocked)return;
    const previous=retained.current?.actor===view.actor&&retained.current.familyId===view.familyId&&retained.current.routeId===id?retained.current.draft:draft;
    const next=update(previous);
    if(pending&&(!next||next.id!==pending.id||next.expectedVersion!==pending.expectedVersion))return;
    retained.current=next?{actor:view.actor,familyId:view.familyId,routeId:id,draft:next}:null;
    setDraft(next);
  }
  const button={minHeight:44,borderWidth:1,borderColor:theme.borderColor,borderRadius:10,padding:12,justifyContent:"center" as const};
  const input={...button,color:theme.color,textAlign:"auto" as const};
  async function more() {
    const controller=currentScope();
    if(!controller||!view?.next||active.current)return;
    const c=new AbortController();active.current=c;setBusy(true);
    try{
      const result=await readVerifiedAddresses(c.signal,view.actor,view.next,view.familyId);
      if(c.signal.aborted)return;
      admitExpiry(controller,result.expiresAt);
      setView(old=>old?.actor===view.actor&&old.familyId===view.familyId&&old.next===view.next?{actor:old.actor,familyId:old.familyId,items:[...old.items,...result.page.items],next:result.page.nextCursor}:old);
    }catch(error){if(!c.signal.aborted){discardOnDenial(error);clear();setMessage("تعذّرت قراءة العناوين؛ أعد التحقق.");}}
    finally{if(active.current===c){active.current=null;setBusy(false);}}
  }
  async function save() {
    const controller=currentScope();
    if(!controller||!view||!draft||active.current||recoveryBlocked)return;
    const change=toChange(draft);
    if(!change||(pending&&(pending.id!==draft.id||pending.expectedVersion!==draft.expectedVersion))){
      setMessage("تحقق من المدينة واسم العنوان وتفاصيله والإحداثيات.");return;
    }
    retained.current={actor:view.actor,familyId:view.familyId,routeId:id,draft};
    const c=new AbortController();active.current=c;setBusy(true);setMessage("");
    try{
      const result=await recoverAddress(view.actor,{id:draft.id,change},c.signal,view.familyId);
      if(c.signal.aborted)return;
      if("expiresAt" in result)admitExpiry(controller,result.expiresAt);
      if(result.kind==="confirmed"||result.kind==="conflict"){
        retained.current=null;
        notice.current={actor:view.actor,familyId:view.familyId,message:result.kind==="confirmed"?"تم التحقق من حفظ العنوان لدى DSH.":"تغيّر العنوان لدى DSH؛ لم يثبت حفظ العملية السابقة."};
        reload();
      }else if(result.kind==="rejected"){
        setPending(null);
        if(result.status===409){
          retained.current=null;notice.current={actor:view.actor,familyId:view.familyId,message:"تغيّر العنوان لدى DSH. أعد قراءة العناوين قبل تعديل جديد."};reload();
        }else setMessage("رفض DSH البيانات أو المدينة المختارة.");
      }else{
        // Never guess which generation exists after a storage/transport failure.
        // A fresh owner reconciliation also restores the correct draft scope.
        notice.current={actor:view.actor,familyId:view.familyId,message:result.kind==="mismatch"?"البيانات تختلف عن عملية الحفظ الأصلية.":"لم تتأكد نتيجة الحفظ؛ جارٍ التحقق من العملية الأصلية."};
        reload();
      }
    }catch(error){
      if(!c.signal.aborted){discardOnDenial(error);clear();setMessage("لم تتأكد نتيجة الحفظ. أعد التحقق من الحساب ثم اقرأ العناوين.");}
    }finally{if(active.current===c){active.current=null;setBusy(false);}}
  }
  const field=(name:keyof Pick<Draft,"label"|"details"|"latitude"|"longitude">,label:string,limit:number)=>
    draft?<TextInput key={name} accessibilityLabel={label} placeholder={label} placeholderTextColor={theme.colorSecondary}
      value={draft[name]} maxLength={limit} editable={!busy&&!recoveryBlocked} onChangeText={value=>updateDraft(old=>old?{...old,[name]:value}:null)}
      style={input}/>:null;
  return <SafeAreaView style={{flex:1,backgroundColor:theme.background}}>
    <ScrollView contentContainerStyle={{padding:16,gap:12,maxWidth:720,width:"100%",alignSelf:"center"}}>
      <Text accessibilityRole="header" style={{fontSize:25,fontWeight:"700",color:theme.color}}>عناويني</Text>
      <Text style={{color:theme.colorSecondary}}>عناوينك الخاصة محفوظة لدى DSH. حفظ الموقع لا يعني أنه مؤهل للتوصيل.</Text>
      <Pressable accessibilityRole="button" onPress={reload} style={button}><Text style={{color:theme.interactiveText}}>تحديث العناوين</Text></Pressable>
      {message?<Text accessibilityRole="alert" style={{color:theme.warningText}}>{message}</Text>:null}
      {!view?<Link href={{ pathname: "/login", params: { returnTo: "/addresses" } }} style={{color:theme.interactiveText}}>التحقق من الحساب</Link>:<>
        {view.items.length===0?<Text style={{color:theme.color}}>لا توجد عناوين مسجلة.</Text>:view.items.map(a=><Pressable key={a.id} accessibilityRole="button"
          disabled={busy||!!pending||recoveryBlocked} style={button} onPress={()=>{updateDraft(()=>toDraft(a));setMap(false);}}>
          <Text style={{color:theme.color,fontWeight:"700"}}>{a.label}</Text><Text style={{color:theme.colorSecondary}}>{serviceCityLabel(a.cityId)} · {a.details}</Text>
        </Pressable>)}
        {view.next?<Pressable accessibilityRole="button" disabled={busy} style={button} onPress={()=>void more()}><Text style={{color:theme.interactiveText}}>المزيد من العناوين</Text></Pressable>:null}
        <Pressable accessibilityRole="button" disabled={busy||!!pending||recoveryBlocked} style={button} onPress={()=>{updateDraft(()=>fresh());setMap(false);}}><Text style={{color:theme.interactiveText}}>إضافة عنوان</Text></Pressable>
        {draft?<View key={draft.id} style={{gap:10}}>
          <Text style={{color:theme.color,fontWeight:"700"}}>{draft.expectedVersion?"تعديل العنوان":"عنوان جديد"}</Text>
          <Text style={{color:theme.color}}>مدينة الخدمة</Text>
          {draft.cityId?<Text style={{color:theme.colorSecondary}}>المدينة المختارة: {serviceCityLabel(draft.cityId)}</Text>:null}
          <ServiceCityScope origin={customerOwnerConfiguration.publicDshOrigin} currentCity={draft.cityId} disabled={busy||recoveryBlocked}
            onApply={city=>updateDraft(old=>old?{...old,cityId:city}:null)}/>
          {field("label","اسم العنوان",80)}{field("details","تفاصيل الوصول",300)}
          {field("latitude","خط العرض",24)}{field("longitude","خط الطول",24)}
          {!recoveryBlocked?<Pressable testID="address-location-open" accessibilityRole="button" accessibilityState={{expanded:map}} disabled={busy} style={button} onPress={()=>setMap(v=>!v)}><Text style={{color:theme.interactiveText}}>{map?"إغلاق محدد الموقع":Platform.OS==="web"?"تحديد الموقع الحالي":"اختيار الموقع على الخريطة"}</Text></Pressable>:null}
          {map&&!recoveryBlocked?<View style={Platform.OS==="web"?undefined:{height:460}}><AddressEditor key={JSON.stringify([draft.id,draft.latitude,draft.longitude])} initialPin={parseDraftCoordinates(draft.latitude,draft.longitude)} onSelect={pin=>{updateDraft(old=>old?{...old,latitude:String(pin.latitude),longitude:String(pin.longitude)}:null);setMap(false);}}/></View>:null}
          <Pressable accessibilityRole="button" disabled={busy||recoveryBlocked||!toChange(draft)} style={button} onPress={()=>void save()}>
            <Text style={{color:theme.interactiveText}}>{busy?"جارٍ التحقق…":pending?"إعادة نفس الحفظ":"حفظ لدى DSH"}</Text>
          </Pressable>
        </View>:null}
      </>}
    </ScrollView>
  </SafeAreaView>;
}
