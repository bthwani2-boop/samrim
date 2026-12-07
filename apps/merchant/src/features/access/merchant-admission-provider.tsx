import { bindRouteForeground } from "@bthwani/device-readiness/route-foreground";
import { createContext, type ReactNode, useContext, useEffect, useState, useSyncExternalStore } from "react";
import { AppState, Platform } from "react-native";
import { readAdmission, readMerchantStanding, requestAdmissionCode, signOutOfAdmission, submitAdmissionCode } from "./admission-transport";
import { createMerchantEntryAccess, type Entry } from "./entry-access";

type Admission = Readonly<{ owner: ReturnType<typeof createMerchantEntryAccess>; view: Entry }>;
const MerchantAdmissionContext = createContext<Admission | null>(null);
// Root owns the one foreground/session lifecycle. Only the focused Expo Slot
// renders a private route; navigating cannot create another session owner.
export function MerchantAdmissionProvider({ children }: Readonly<{ children: ReactNode }>) {
  const [owner] = useState(() => createMerchantEntryAccess({
    read: readAdmission, standing: readMerchantStanding, requestCode: requestAdmissionCode,
    verify: submitAdmissionCode, leave: signOutOfAdmission,
  }));
  const view = useSyncExternalStore(owner.subscribe, owner.getSnapshot, owner.getServerSnapshot);
  useEffect(() => bindRouteForeground(Platform.OS, AppState, owner.open), [owner]);
  return <MerchantAdmissionContext.Provider value={{ owner, view }}>{children}</MerchantAdmissionContext.Provider>;
}
export function useMerchantAdmission() {
  const value = useContext(MerchantAdmissionContext);
  if (!value) throw new Error("Merchant admission provider is missing");
  return value;
}
