import { useFocusEffect } from "expo-router";
import { useCallback } from "react";
import { AppState, Platform } from "react-native";
import { bindCustomerForeground } from "../access/customer-foreground";
import { type CartDisplayScope, createCartDisplayLifetime } from "./cart-session";

export function useCartForeground(start: (scope: CartDisplayScope) => () => void) {
  useFocusEffect(useCallback(() => bindCustomerForeground(Platform.OS, AppState, active => {
    const lifetime = createCartDisplayLifetime(active, start);
    return { sync: lifetime.sync, hide: lifetime.hide, stop: lifetime.dispose };
  }), [start]));
}
