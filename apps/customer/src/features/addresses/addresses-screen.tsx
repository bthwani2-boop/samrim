import { DshPublicError } from "@bthwani/dsh";
import { useMobileAppearance } from "@bthwani/tamagui-config/appearance";
import { randomUUID } from "expo-crypto";
import { Link, useLocalSearchParams } from "expo-router";
import { useCallback, useRef, useState } from "react";
import { Platform, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { customerOwnerConfiguration } from "../access/owner-configuration";
import type { PrivatePresentationScope } from "../access/private-presentation-scope";
import { usePrivatePresentation } from "../access/use-private-presentation";
import { serviceCityLabel } from "../location/service-city-label";
import ServiceCityScope from "../location/service-city-scope";
import { customerRecoveryStorage } from "../mutation-recovery/recovery-storage";
import AddressEditor from "./address-editor";
import { parseDraftCoordinates } from "./address-location-selection";
import { createAddressRecovery } from "./address-recovery";
import { readVerifiedAddress, readVerifiedAddresses, verifyAddressSession, writeVerifiedAddress } from "./address-transport";
import { type AddressDraft, type AddressScreenMemory, type AddressScreenView, emptyAddressScreen, openAddressScreen, toAddressChange } from "./addresses-screen-controller";

const recoverAddress = createAddressRecovery(customerRecoveryStorage, {
  read: async (actor, id, signal, familyId) => {
    try {
      return { kind: "found", ...await readVerifiedAddress(signal, actor, id, familyId) };
    } catch (error) {
      if (!(error instanceof DshPublicError) || error.status !== 404 || error.code !== "ADDRESS_NOT_FOUND") throw error;
      if (error.settledExpiresAt === undefined) throw new DshPublicError(503, "OWNER_UNAVAILABLE");
      return { kind: "missing", expiresAt: error.settledExpiresAt };
    }
  },
  write: writeVerifiedAddress,
});

const transport = { list: readVerifiedAddresses, read: readVerifiedAddress, verify: verifyAddressSession, recover: recoverAddress, randomUUID };

export default function AddressesScreen() {
  const { id } = useLocalSearchParams<{ id?: string }>();
  return <AddressesEntry key={JSON.stringify(id)} routeId={id} />;
}

function AddressesEntry({ routeId }: { routeId: string | undefined }) {
  const { theme } = useMobileAppearance();
  const [snapshot, setSnapshot] = useState<{ scope: PrivatePresentationScope; view: AddressScreenView } | null>(null);
  const [revision, setRevision] = useState(0);
  const memory = useRef<AddressScreenMemory>({ retained: null, notice: null });
  const entry = useRef<ReturnType<typeof openAddressScreen> | null>(null);
  const restart = useCallback(() => setRevision(value => value + 1), []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: revision explicitly requests a fresh canonical foreground entry.
  usePrivatePresentation(useCallback(scope => {
    const visit = openAddressScreen(scope, routeId, memory.current, transport, view => setSnapshot({ scope, view }), restart);
    entry.current = visit;
    return () => {
      entry.current = null;
      visit.dispose();
      setSnapshot(null);
    };
  }, [routeId, revision, restart]));

  const visible = snapshot?.scope.isCurrent() === true;
  const { phase, view, draft, pending, recoveryBlocked, message, busy, map } = visible ? snapshot.view : emptyAddressScreen;
  const visit = visible ? entry.current : null;
  const reload = () => { entry.current?.dispose(); restart(); };
  const updateDraft = (change: (old: AddressDraft | null) => AddressDraft | null) => visit?.updateDraft(change);
  const button={minHeight:44,borderWidth:1,borderColor:theme.borderColor,borderRadius:10,padding:12,justifyContent:"center" as const};
  const input={...button,color:theme.color,textAlign:"auto" as const};
  const field=(name:keyof Pick<AddressDraft,"label"|"details"|"latitude"|"longitude">,label:string,limit:number)=>
    draft?<TextInput key={name} accessibilityLabel={label} placeholder={label} placeholderTextColor={theme.colorSecondary}
      value={draft[name]} maxLength={limit} editable={!busy&&!recoveryBlocked} onChangeText={value=>updateDraft(old=>old?{...old,[name]:value}:null)}
      style={input}/>:null;
  return <SafeAreaView style={{flex:1,backgroundColor:theme.background}}>
    <ScrollView contentContainerStyle={{padding:16,gap:12,maxWidth:720,width:"100%",alignSelf:"center"}}>
      <Text accessibilityRole="header" style={{fontSize:25,fontWeight:"700",color:theme.color}}>عناويني</Text>
      <Text style={{color:theme.colorSecondary}}>عناوينك الخاصة محفوظة لدى DSH. حفظ الموقع لا يعني أنه مؤهل للتوصيل.</Text>
      <Pressable accessibilityRole="button" onPress={reload} style={button}><Text style={{color:theme.interactiveText}}>تحديث العناوين</Text></Pressable>
      {message?<Text accessibilityRole="alert" style={{color:theme.warningText}}>{message}</Text>:null}
      {phase==="concealed"||phase==="loading"?<Text testID="addresses-loading" accessibilityLiveRegion="polite" style={{color:theme.colorSecondary}}>جارٍ التحقق من الجلسة والعناوين.</Text>:null}
      {phase==="session-required"?<Link href={{ pathname: "/login", params: { returnTo: "/addresses" } }} style={{color:theme.interactiveText}}>التحقق من الحساب</Link>:null}
      {view?<>
        {view.items.length===0?<Text style={{color:theme.color}}>لا توجد عناوين مسجلة.</Text>:view.items.map(a=><Pressable key={a.id} accessibilityRole="button"
          disabled={busy||!!pending||recoveryBlocked} style={button} onPress={()=>visit?.choose(a)}>
          <Text style={{color:theme.color,fontWeight:"700"}}>{a.label}</Text><Text style={{color:theme.colorSecondary}}>{serviceCityLabel(a.cityId)} · {a.details}</Text>
        </Pressable>)}
        {view.next?<Pressable accessibilityRole="button" disabled={busy} style={button} onPress={()=>void visit?.more()}><Text style={{color:theme.interactiveText}}>المزيد من العناوين</Text></Pressable>:null}
        <Pressable accessibilityRole="button" disabled={busy||!!pending||recoveryBlocked} style={button} onPress={()=>visit?.add()}><Text style={{color:theme.interactiveText}}>إضافة عنوان</Text></Pressable>
        {draft?<View key={draft.id} style={{gap:10}}>
          <Text style={{color:theme.color,fontWeight:"700"}}>{draft.expectedVersion?"تعديل العنوان":"عنوان جديد"}</Text>
          <Text style={{color:theme.color}}>مدينة الخدمة</Text>
          {draft.cityId?<Text style={{color:theme.colorSecondary}}>المدينة المختارة: {serviceCityLabel(draft.cityId)}</Text>:null}
          <ServiceCityScope origin={customerOwnerConfiguration.publicDshOrigin} currentCity={draft.cityId} disabled={busy||recoveryBlocked}
            onApply={city=>updateDraft(old=>old?{...old,cityId:city}:null)}/>
          {field("label","اسم العنوان",80)}{field("details","تفاصيل الوصول",300)}
          {field("latitude","خط العرض",24)}{field("longitude","خط الطول",24)}
          {!recoveryBlocked?<Pressable testID="address-location-open" accessibilityRole="button" accessibilityState={{expanded:map}} disabled={busy} style={button} onPress={()=>visit?.toggleMap()}><Text style={{color:theme.interactiveText}}>{map?"إغلاق محدد الموقع":Platform.OS==="web"?"تحديد الموقع الحالي":"اختيار الموقع على الخريطة"}</Text></Pressable>:null}
          {map&&!recoveryBlocked?<View style={Platform.OS==="web"?undefined:{height:460}}><AddressEditor key={JSON.stringify([draft.id,draft.latitude,draft.longitude])} initialPin={parseDraftCoordinates(draft.latitude,draft.longitude)} onSelect={pin=>visit?.selectPin(pin)}/></View>:null}
          <Pressable accessibilityRole="button" disabled={busy||recoveryBlocked||!toAddressChange(draft)} style={button} onPress={()=>void visit?.save()}>
            <Text style={{color:theme.interactiveText}}>{busy?"جارٍ التحقق…":pending?"إعادة نفس الحفظ":"حفظ لدى DSH"}</Text>
          </Pressable>
        </View>:null}
      </>:null}
    </ScrollView>
  </SafeAreaView>;
}
