import { useFocusEffect } from "expo-router";
import { useCallback } from "react";
import { AppState, Platform } from "react-native";
import { type CartDisplayScope, createCartDisplayLifetime } from "./cart-session";

export function useCartForeground(start: (scope: CartDisplayScope) => () => void) {
  useFocusEffect(useCallback(() => {
    const lifetime = createCartDisplayLifetime(() => Platform.OS === "web"
      ? document.visibilityState === "visible" && document.hasFocus()
      : AppState.currentState === "active", start);
    if (Platform.OS === "web") {
      window.addEventListener("focus", lifetime.sync);
      window.addEventListener("blur", lifetime.hide);
      document.addEventListener("visibilitychange", lifetime.sync);
      lifetime.sync();
      return () => {
        lifetime.dispose();
        window.removeEventListener("focus", lifetime.sync);
        window.removeEventListener("blur", lifetime.hide);
        document.removeEventListener("visibilitychange", lifetime.sync);
      };
    }
    const subscription = AppState.addEventListener("change", state => {
      if (state === "active") lifetime.sync();
      else lifetime.hide();
    });
    lifetime.sync();
    return () => { lifetime.dispose(); subscription.remove(); };
  }, [start]));
}
