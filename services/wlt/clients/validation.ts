import { isolatedIdentityStorageOrigin } from "@bthwani/identity";
import { WltReadError } from "./errors.ts";

// Admit one detached record of exact own enumerable data fields. Reading a
// financial value never calls an accessor or inherits an optional field.
export function exactRecord(value: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const record: Record<string, unknown> = Object.create(null);
    for (const key of Reflect.ownKeys(descriptors)) {
      if (typeof key !== "string" || (!required.includes(key) && !optional.includes(key))) throw new Error();
      const field = descriptors[key];
      if (!field?.enumerable || !Object.hasOwn(field, "value")) throw new Error();
      record[key] = field.value;
    }
    if (!required.every(key => Object.hasOwn(record, key))) throw new Error();
    return record;
  } catch {
    throw new WltReadError(502);
  }
}

// JSON arrays contain exactly their indexed data fields, not executable
// iterators, accessors, inherited elements or auxiliary properties.
// Bound length before capturing own data and detach the sequence.
export function exactArray(value: unknown, min: number, max: number): unknown[] {
  try {
    if (!Array.isArray(value)) throw new Error();
    const length = Object.getOwnPropertyDescriptor(value, "length")?.value;
    if (!Number.isSafeInteger(length) || length < min || length > max) throw new Error();
    const descriptors = Object.getOwnPropertyDescriptors(value as object);
    if (Reflect.ownKeys(descriptors).length !== length + 1 ||
      descriptors.length?.value !== length) throw new Error();
    const result: unknown[] = [];
    for (let index = 0; index < length; index++) {
      const key = String(index);
      const field = descriptors[key];
      if (!Object.hasOwn(descriptors, key) || !field?.enumerable ||
        !Object.hasOwn(field, "value")) throw new Error();
      result.push(field.value);
    }
    return result;
  } catch {
    throw new WltReadError(502);
  }
}

// A wallet aggregate is a nonnegative decimal projection, not one bigint entry.
// Keep whole YER as exact text throughout the SDK.
export function aggregateYerValid(value: unknown): value is string {
  return typeof value === "string" && /^(0|[1-9][0-9]{0,37})$/.test(value);
}

// Every individual posting, allocation component and subscription uses the
// PostgreSQL bigint domain. Only individual zero-valued allocation legs admit zero.
export function int64YerValid(value: unknown, positive: boolean): value is string {
  return aggregateYerValid(value) && value.length <= 19 &&
    (!positive || value !== "0") && BigInt(value) <= 9223372036854775807n;
}

export function fundingIdValid(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9._-]{8,128}$/.test(value);
}

/** One explicit isolated HTTP address contract for WLT selection and exchange.
 * The valid default port is intentional; input is never coerced or repaired.
 */
export function isolatedWltAddress(origin: unknown): { host: "127.0.0.1" | "10.0.2.2"; port: number } | null {
  if (typeof origin !== "string") return null;
  const match = /^http:\/\/(127\.0\.0\.1|10\.0\.2\.2):([1-9][0-9]{0,4})$/.exec(origin);
  if (!match || match[0] !== origin) return null;
  const host = match[1];
  const port = Number(match[2]);
  return (host === "127.0.0.1" || host === "10.0.2.2") && port <= 65535 ? { host, port } : null;
}

// One native development connection for the WLT owner. ADB reverse and the
// verified emulator alias select transport only; WLT independently admits the
// actor, operation and Store. The command contracts do not grant money access
// merely because the device can reach the owner.
export function isolatedNativeWltOrigin(
  platform: string, isDevice: boolean | null | undefined,
  identityOrigin: string | undefined, wltOrigin: string | undefined,
  development: boolean,
): string | null {
  if (platform !== "android" || development !== true || typeof wltOrigin !== "string") return null;
  const identity = isolatedIdentityStorageOrigin(identityOrigin, "http");
  const wallet = isolatedWltAddress(wltOrigin);
  if (identity === null || wallet === null) return null;
  const identityAddress = new URL(identity);
  if (identityAddress.hostname === "127.0.0.1" && identityAddress.port === "3211" &&
      wallet.host === "127.0.0.1" && wallet.port === 3213) return wltOrigin;
  return isDevice === false && identityAddress.hostname === "10.0.2.2" &&
    wallet.host === "10.0.2.2" && Number(identityAddress.port) !== wallet.port ? wltOrigin : null;
}

// One exact PostgreSQL microsecond domain. Reads must use UTC with at
// most six fraction digits. Proposal inputs may also use RFC 3339 offsets
// and trailing zero precision, but neither profile may round a value.
const financialStamp = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.([0-9]{1,6}0*))?(Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])$/;

export function postgresFinancialInstant(value: unknown, profile: "read" | "proposal" = "read"): string | null {
  if (typeof value !== "string") return null;
  const match = financialStamp.exec(value);
  if (!match || match[0] !== value) return null;
  const [, seconds = "", fraction = "", zone = ""] = match;
  if (profile === "read" && (zone !== "Z" || fraction.length > 6)) return null;
  const local = Date.parse(seconds + "Z");
  if (!Number.isFinite(local) || new Date(local).toISOString().slice(0, 19) !== seconds) return null;
  const instant = new Date(seconds + zone);
  const year = instant.getUTCFullYear();
  if (!(year >= 1 && year <= 9999)) return null;
  const utc = instant.toISOString().slice(0, 19);
  if (utc === "0001-01-01T00:00:00" && !/[1-9]/.test(fraction)) return null;
  return utc + "." + fraction.slice(0, 6).padEnd(6, "0");
}
