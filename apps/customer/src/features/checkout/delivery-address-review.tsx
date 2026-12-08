import type { CustomerAddress, DeliveryServiceability } from "@bthwani/dsh";
import { useMobileAppearance } from "@bthwani/expo-experience/appearance";
import { Link } from "expo-router";
import { useCallback, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { formatExactYer } from "../../components/format-exact-yer";
import type { PrivatePresentationScope } from "../access/private-presentation-scope";
import { usePrivatePresentation } from "../access/use-private-presentation";
import { readVerifiedAddresses, readVerifiedDeliveryServiceability, verifyAddressSession } from "../addresses/address-transport";
import { serviceCityLabel } from "../location/service-city-label";
import { type DeliveryAddressReviewViewState, emptyDeliveryAddressReview, openDeliveryAddressReview } from "./delivery-address-review-controller";

type ReviewProps = Readonly<{
  actorId: string;
  storeId: string;
  familyId: string | undefined;
  onSelectionChange?: (address: Pick<CustomerAddress, "id" | "version"> | null) => void;
  showFeePreview?: boolean;
}>;

const transport = {
  list: readVerifiedAddresses,
  verify: verifyAddressSession,
  serviceability: readVerifiedDeliveryServiceability,
};

export default function DeliveryAddressReview(props: ReviewProps) {
  const [revision, setRevision] = useState(0);
  return <DeliveryAddressReviewEntry key={JSON.stringify([props.actorId, props.storeId, props.familyId, revision])}
    {...props} reload={() => setRevision(value => value + 1)} />;
}

function DeliveryAddressReviewEntry({ actorId, storeId, familyId, onSelectionChange, showFeePreview = true, reload }: ReviewProps & { reload: () => void }) {
  const [snapshot, setSnapshot] = useState<{ scope: PrivatePresentationScope; view: DeliveryAddressReviewViewState } | null>(null);
  const entry = useRef<{ scope: PrivatePresentationScope; visit?: ReturnType<typeof openDeliveryAddressReview> } | null>(null);

  usePrivatePresentation(useCallback(scope => {
    // Reserve the view binding before the controller can publish or invoke
    // a parent callback. A retired visit cannot clear a successor's state.
    const binding: NonNullable<typeof entry.current> = { scope };
    entry.current = binding;
    const visit = openDeliveryAddressReview(scope, { actorId, storeId, familyId }, transport,
      view => { if (entry.current === binding) setSnapshot({ scope, view }); },
      selection => { if (entry.current === binding) onSelectionChange?.(selection); });
    if (entry.current === binding) binding.visit = visit;
    else visit.dispose();
    return () => {
      try { visit.dispose(); }
      finally {
        if (entry.current === binding) {
          entry.current = null;
          setSnapshot(null);
        }
      }
    };
  }, [actorId, storeId, familyId, onSelectionChange]));

  const view = snapshot && entry.current?.scope === snapshot.scope && snapshot.scope.isCurrent()
    ? snapshot.view : emptyDeliveryAddressReview;
  return <DeliveryAddressReviewView {...view} showFeePreview={showFeePreview}
    select={async address => { await entry.current?.visit?.select(address); }}
    more={async () => { await entry.current?.visit?.more(); }}
    reload={() => { entry.current?.visit?.dispose(); reload(); }} />;
}

type ReviewViewProps = DeliveryAddressReviewViewState & Readonly<{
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
