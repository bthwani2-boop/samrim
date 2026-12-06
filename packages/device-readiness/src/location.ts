import { createReadiness } from "./readiness.ts";

type LocationReady = Readonly<{
  kind: "ready"; granted: boolean; servicesEnabled: boolean;
  action: "request-permission" | "permission-settings" | "service-settings" | null;
}>;
type LocationPort = Readonly<{
  getPermission: () => Promise<Readonly<{ granted: boolean; canAskAgain: boolean }>>;
  getServices: () => Promise<boolean>;
  requestPermission: () => Promise<unknown>;
  openSettings: () => Promise<unknown>;
  openServicesSettings?: () => Promise<unknown>;
}>;

/** Foreground device readiness only; never collects a position or toggles
 * system settings. The owner admits one explicit action from current facts. */
export function createDeviceLocationController(port: LocationPort) {
  return createReadiness<LocationReady>({
    supported: true,
    busy: { kind: "checking" },
    failure: { kind: "unavailable" },
    async read() {
      const [permission, servicesEnabled] = await Promise.all([
        port.getPermission(),
        port.getServices(),
      ]);
      if (!permission || typeof permission.granted !== "boolean" ||
        typeof permission.canAskAgain !== "boolean" || typeof servicesEnabled !== "boolean") {
        throw new Error("DEVICE_LOCATION_FACTS_INVALID");
      }
      const action: LocationReady["action"] = !permission.granted
        ? permission.canAskAgain ? "request-permission" : "permission-settings"
        : !servicesEnabled && port.openServicesSettings ? "service-settings" : null;
      return { kind: "ready", granted: permission.granted, servicesEnabled, action };
    },
    command(reading) {
      if (reading.kind !== "ready") return null;
      switch (reading.action) {
        case "request-permission": return port.requestPermission;
        case "permission-settings": return port.openSettings;
        case "service-settings": return port.openServicesSettings ?? null;
        case null: return null;
      }
    },
  });
}
