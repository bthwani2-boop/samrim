export type NativePushTokenResult = Readonly<{
  platform: "android" | "ios";
  provider: "expo" | "fcm";
  pushToken: string;
}>;

export type NativePushTokenProvider = Readonly<{
  getExpoPushTokenAsync: (options: { projectId: string }) => Promise<{ data?: unknown }>;
  getDevicePushTokenAsync: () => Promise<{ data?: unknown }>;
}>;

// Acquires a native remote push token only when notification permission is
// explicitly granted on Android or iOS. Never prompts, fabricates tokens, or
// executes on Web.
export async function acquireNativePushToken(options: Readonly<{
  platform: string;
  permissionGranted: boolean;
  easProjectId: string;
  mode?: "expo" | "fcm";
  provider?: NativePushTokenProvider;
}>): Promise<NativePushTokenResult | null> {
  if (!options.permissionGranted) return null;
  if (options.platform !== "android" && options.platform !== "ios") return null;
  const mode = options.mode ?? "expo";
  const api: NativePushTokenProvider = options.provider ?? (await import("expo-notifications"));
  const raw = mode === "expo"
    ? (options.easProjectId ? (await api.getExpoPushTokenAsync({ projectId: options.easProjectId }))?.data : null)
    : (await api.getDevicePushTokenAsync())?.data;
  if (typeof raw !== "string") return null;
  const pushToken = raw.trim();
  if (pushToken.length < 16 || pushToken.length > 512) return null;
  if (mode === "expo" && !((pushToken.startsWith("ExponentPushToken[") || pushToken.startsWith("ExpoPushToken[")) && pushToken.endsWith("]"))) {
    return null;
  }
  return Object.freeze({ platform: options.platform, provider: mode, pushToken });
}
