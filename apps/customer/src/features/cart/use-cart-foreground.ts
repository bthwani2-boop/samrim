import { bindRouteForeground } from "@bthwani/device-readiness/route-foreground";
import { useFocusEffect } from "expo-router";
import { useCallback } from "react";
import { AppState, Platform } from "react-native";
import { type CartDisplayScope, createCartDisplayLifetime } from "./cart-session";

export function useCartForeground(start: (scope: CartDisplayScope) => () => void) {
  useFocusEffect(useCallback(() => bindRouteForeground(Platform.OS, AppState, active => {
    const lifetime = createCartDisplayLifetime(active, start);
    return { sync: lifetime.sync, hide: lifetime.hide, stop: lifetime.dispose };
  }), [start]));
}
