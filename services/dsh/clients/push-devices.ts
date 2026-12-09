import { captureJsonRecord } from "@bthwani/http-json";
import { isIdentityActorId, isIdentityCredential } from "@bthwani/identity";
import { dshOperations } from "./generated/dsh-operations.ts";
import { isIsolatedDshOrigin } from "./owner-endpoint.ts";
import { DshPublicError } from "./owner-error.ts";
import { consumeOwnerResponse, readBoundedOwnerJSON } from "./owner-response.ts";

const deviceIdPattern = /^[A-Za-z0-9._-]{8,128}$/;
const platforms = ["android", "ios"] as const;
const providers = ["expo", "fcm"] as const;
const roles = ["customer", "merchant", "captain"] as const;

export type PushDevicePlatform = (typeof platforms)[number];
export type PushDeviceProvider = (typeof providers)[number];
export type PushDeviceRole = (typeof roles)[number];

export type PushDeviceRegistrationInput = Readonly<{
  platform: PushDevicePlatform;
  provider: PushDeviceProvider;
  pushToken: string;
}>;

export type PushDeviceReceipt = Readonly<{
  actorId: string;
  role: PushDeviceRole;
  deviceId: string;
  platform: PushDevicePlatform;
  provider: PushDeviceProvider;
  active: true;
}>;

export type PushDeviceRevocation = Readonly<{
  actorId: string;
  role: PushDeviceRole;
  deviceId: string;
  active: false;
}>;

export function validPushDeviceId(value: unknown): value is string {
  return typeof value === "string" && deviceIdPattern.test(value);
}

export function validPushToken(provider: PushDeviceProvider, token: unknown): token is string {
  if (typeof token !== "string" || token.trim() !== token) return false;
  let count = 0;
  for (const ch of token) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return false;
    count++;
  }
  if (count < 16 || count > 512) return false;
  if (provider === "expo") {
    return (token.startsWith("ExponentPushToken[") || token.startsWith("ExpoPushToken[")) && token.endsWith("]");
  }
  return provider === "fcm";
}

export function parsePushDeviceReceipt(
  value: unknown,
  expected: Readonly<{ actorId: string; role: PushDeviceRole; deviceId: string; platform: PushDevicePlatform; provider: PushDeviceProvider }>,
): PushDeviceReceipt {
  const data = captureJsonRecord(value, ["actorId", "role", "deviceId", "platform", "provider", "active"]);
  if (
    !data ||
    data.actorId !== expected.actorId ||
    data.role !== expected.role ||
    data.deviceId !== expected.deviceId ||
    data.platform !== expected.platform ||
    data.provider !== expected.provider ||
    data.active !== true
  ) {
    throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  }
  return Object.freeze({ ...expected, active: true });
}

export function parsePushDeviceRevocation(
  value: unknown,
  expected: Readonly<{ actorId: string; role: PushDeviceRole; deviceId: string }>,
): PushDeviceRevocation {
  const data = captureJsonRecord(value, ["actorId", "role", "deviceId", "active"]);
  if (
    !data ||
    data.actorId !== expected.actorId ||
    data.role !== expected.role ||
    data.deviceId !== expected.deviceId ||
    data.active !== false
  ) {
    throw new DshPublicError(502, "OWNER_RESPONSE_INVALID");
  }
  return Object.freeze({ ...expected, active: false });
}

export async function registerCurrentActorPushDevice(
  origin: string,
  bearer: string,
  actorId: string,
  role: PushDeviceRole,
  deviceId: string,
  input: PushDeviceRegistrationInput,
  signal: AbortSignal,
): Promise<PushDeviceReceipt> {
  if (
    !isIsolatedDshOrigin(origin) ||
    !isIdentityCredential(bearer) ||
    !isIdentityActorId(actorId) ||
    !roles.includes(role) ||
    !validPushDeviceId(deviceId) ||
    !platforms.includes(input.platform) ||
    !providers.includes(input.provider) ||
    !validPushToken(input.provider, input.pushToken)
  ) {
    throw new DshPublicError(400, "INVALID_REQUEST");
  }
  const op = dshOperations.registerCurrentActorPushDevice;
  const url = origin + op.path.replace("{deviceId}", deviceId);
  const response = await fetch(url, {
    method: op.method,
    signal,
    redirect: "error",
    credentials: "omit",
    cache: "no-store",
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${bearer}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      platform: input.platform,
      provider: input.provider,
      pushToken: input.pushToken,
    }),
  });
  return consumeOwnerResponse(response, async () => {
    if (response.status !== 200) {
      throw new DshPublicError(response.status, response.status === 401 ? "UNAUTHORIZED" : response.status === 403 ? "FORBIDDEN" : "OWNER_UNAVAILABLE");
    }
    const json = await readBoundedOwnerJSON(response, 4096, 4096, signal, "private-json");
    return parsePushDeviceReceipt(json, { actorId, role, deviceId, platform: input.platform, provider: input.provider });
  });
}

export async function revokeCurrentActorPushDevice(
  origin: string,
  bearer: string,
  actorId: string,
  role: PushDeviceRole,
  deviceId: string,
  signal: AbortSignal,
): Promise<PushDeviceRevocation> {
  if (
    !isIsolatedDshOrigin(origin) ||
    !isIdentityCredential(bearer) ||
    !isIdentityActorId(actorId) ||
    !roles.includes(role) ||
    !validPushDeviceId(deviceId)
  ) {
    throw new DshPublicError(400, "INVALID_REQUEST");
  }
  const op = dshOperations.revokeCurrentActorPushDevice;
  const url = origin + op.path.replace("{deviceId}", deviceId);
  const response = await fetch(url, {
    method: op.method,
    signal,
    redirect: "error",
    credentials: "omit",
    cache: "no-store",
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${bearer}`,
    },
  });
  return consumeOwnerResponse(response, async () => {
    if (response.status !== 200) {
      throw new DshPublicError(response.status, response.status === 401 ? "UNAUTHORIZED" : response.status === 403 ? "FORBIDDEN" : "OWNER_UNAVAILABLE");
    }
    const json = await readBoundedOwnerJSON(response, 4096, 4096, signal, "private-json");
    return parsePushDeviceRevocation(json, { actorId, role, deviceId });
  });
}
