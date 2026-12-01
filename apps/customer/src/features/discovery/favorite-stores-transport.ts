import { isDevice } from "expo-device";
import { Platform } from "react-native";
import { readCustomerAdmission, withVerifiedNativeCustomerRead } from "../access/customer-session-transport";
import { createNativeFavoriteStores } from "./favorite-stores-session.ts";

const native = createNativeFavoriteStores({
  configuration: () => ({
    platform: Platform.OS, isDevice,
    identityOrigin: process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_IDENTITY_ORIGIN,
    dshOrigin: process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_DSH_ORIGIN,
  }),
  readAdmission: readCustomerAdmission,
  withRead: withVerifiedNativeCustomerRead,
});

export const { verifyFavoriteSession, readFavoriteStores, readFavoriteStore, writeFavoriteStore } = native;
