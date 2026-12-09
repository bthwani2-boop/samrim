import { createMobileAppearanceRoot } from "@bthwani/expo-experience/appearance";
import { Slot } from "expo-router";
import * as SecureStore from "expo-secure-store";
import { View } from "react-native";
import { MerchantAdmissionProvider } from "../src/features/access/merchant-admission-provider";

export default createMobileAppearanceRoot(
  "bthwani.stage4.merchant.theme", SecureStore.getItemAsync, SecureStore.setItemAsync,
  backgroundColor => <View style={{ flex: 1, backgroundColor }}><MerchantAdmissionProvider><Slot /></MerchantAdmissionProvider></View>,
);
