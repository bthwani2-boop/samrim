import { bindRouteForeground } from "@bthwani/device-readiness/route-foreground";
import { useFocusEffect } from "expo-router";
import { useCallback } from "react";
import { AppState, Platform } from "react-native";
import { createPrivatePresentationScope, type PrivatePresentationScope } from "./private-presentation-scope";

export function usePrivatePresentation(start: (scope: PrivatePresentationScope) => () => void) {
  useFocusEffect(useCallback(() => bindRouteForeground(Platform.OS, AppState, active => {
    const lifetime = createPrivatePresentationScope(active, start);
    return { sync: lifetime.sync, hide: lifetime.hide, stop: lifetime.dispose };
  }), [start]));
}
