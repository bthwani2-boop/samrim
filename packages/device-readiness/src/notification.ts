import { createReadiness, type Reading } from "./readiness.ts";

type NotificationReady = Readonly<{ kind: "ready"; permission: "granted" | "limited" | "denied" }>;
type NotificationPort = Readonly<{
  platform: string;
  iosAuthorization: Readonly<{
    NOT_DETERMINED: number; DENIED: number; AUTHORIZED: number; PROVISIONAL: number; EPHEMERAL: number;
  }>;
  getPermission: () => Promise<Readonly<{ granted: boolean; ios?: Readonly<{ status: number }> }>>;
  openSettings: () => Promise<unknown>;
}>;

/** Device permission only; no token, delivery, or inbox authority. */
export function createDeviceNotificationController(port: NotificationPort) {
  return createReadiness<NotificationReady>({
    supported: port.platform === "android" || port.platform === "ios",
    busy: { kind: "opening" },
    failure: { kind: "settings-failed" },
    async read() {
      const permission = await port.getPermission();
      // Expo's iOS-specific authorization status is authoritative, not the root flag.
      if (port.platform === "ios") {
        const status = permission.ios?.status;
        const ios = port.iosAuthorization;
        if (status === ios.PROVISIONAL || status === ios.EPHEMERAL) return { kind: "ready", permission: "limited" };
        if (status === ios.AUTHORIZED) return { kind: "ready", permission: "granted" };
        if (status === ios.NOT_DETERMINED || status === ios.DENIED) return { kind: "ready", permission: "denied" };
        throw new Error("DEVICE_NOTIFICATION_PERMISSION_INVALID");
      }
      if (typeof permission.granted !== "boolean") throw new Error("DEVICE_NOTIFICATION_PERMISSION_INVALID");
      return { kind: "ready", permission: permission.granted ? "granted" : "denied" };
    },
    command: () => port.openSettings,
  });
}

/** Shared notification permission copy, independent of any renderer or account inbox. */
export const deviceNotificationCopy = Object.freeze({
  title: "إشعارات الجهاز",
  settings: "فتح إعدادات التطبيق",
  refresh: "إعادة التحقق",
  scope: "هذه حالة إذن الجهاز فقط، وليست تأكيدًا على تفعيل إشعارات الطلبات أو وصولها.",
});

type NotificationPresentation = Readonly<{
  message: string;
  tone: "secondary" | "warning" | "success";
  feedback: "none" | "polite" | "alert";
  status: "settings-error" | "read-error" | "permission" | null;
  canAct: boolean;
}>;

/** Project the same permission facts and available actions for every app. */
export function describeDeviceNotification(
  reading: Reading<NotificationReady>, supported: boolean,
): NotificationPresentation {
  if (!supported) {
    return { message: "يمكنك إدارة إذن الإشعارات من تطبيق الهاتف.", tone: "secondary", feedback: "none", status: null, canAct: false };
  }
  switch (reading.kind) {
    case "checking":
      return { message: "جارٍ التحقق من إذن الإشعارات…", tone: "secondary", feedback: "polite", status: null, canAct: false };
    case "opening":
      return { message: "جارٍ فتح الإعدادات…", tone: "secondary", feedback: "polite", status: null, canAct: false };
    case "settings-failed":
      return { message: "تعذّر فتح إعدادات التطبيق. حاول مجددًا.", tone: "warning", feedback: "alert", status: "settings-error", canAct: true };
    case "unavailable":
      return { message: "تعذّر التحقق من الإذن. أعد المحاولة.", tone: "warning", feedback: "alert", status: "read-error", canAct: true };
    case "ready":
      switch (reading.permission) {
        case "granted":
          return { message: "إذن الإشعارات ممنوح", tone: "success", feedback: "none", status: "permission", canAct: true };
        case "limited":
          return { message: "إذن الإشعارات محدود", tone: "warning", feedback: "none", status: "permission", canAct: true };
        case "denied":
          return { message: "إذن الإشعارات غير ممنوح", tone: "warning", feedback: "none", status: "permission", canAct: true };
      }
  }
}
