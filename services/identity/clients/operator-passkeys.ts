import { exactJsonKeys } from "@bthwani/http-json";
import { isIdentityCredential } from "./identity-evidence.ts";
import { record as object } from "./owner-response.ts";

type CeremonyOptions<T> = Readonly<{ ceremonyId: string; options: { publicKey: T } }>;
type AuthenticationJSON = Parameters<typeof PublicKeyCredential.parseRequestOptionsFromJSON>[0];
type RegistrationJSON = Parameters<typeof PublicKeyCredential.parseCreationOptionsFromJSON>[0];

function exact(value: Record<string, unknown> | null, keys: readonly string[]): value is Record<string, unknown> {
  return value !== null && exactJsonKeys(value, keys);
}

// The same bounded canonical base64url representation serves both binary
// WebAuthn fields. Native decoding and exact re-encoding reject unused-bit
// aliases. Compute unpadded length from byte count; never rescan a suffix.
function canonicalBinary(value: unknown, minimum: number, maximum: number): value is string {
  if (typeof value !== "string" || value.length < Math.ceil(minimum * 4 / 3) ||
      value.length > Math.ceil(maximum * 4 / 3) || /[^A-Za-z0-9_-]/.test(value)) return false;
  try {
    const bytes = atob(value.replaceAll("-", "+").replaceAll("_", "/"));
    if (bytes.length < minimum || bytes.length > maximum) return false;
    const canonical = btoa(bytes).slice(0, Math.ceil(bytes.length * 4 / 3))
      .replaceAll("+", "-").replaceAll("/", "_");
    return canonical === value;
  } catch {
    return false;
  }
}

function validChallenge(value: unknown): value is string {
  return canonicalBinary(value, 32, 768);
}

function ceremonyKey(value: unknown): Record<string, unknown> | null {
  const envelope = object(value);
  if (!exact(envelope, ["ceremonyId", "options"]) || !isIdentityCredential(envelope.ceremonyId)) return null;
  const options = object(envelope.options);
  if (!exact(options, ["publicKey"])) return null;
  const key = object(options.publicKey);
  return key && validChallenge(key.challenge) ? key : null;
}

// Only BThwani's RP and assurance policy is validated here. Native WebAuthn
// owns the remaining WebIDL conversion; Identity owns the signed ceremony.
export function parsePasskeyOptions(value: unknown): CeremonyOptions<AuthenticationJSON> | null {
  const key = ceremonyKey(value);
  return key?.rpId === "localhost" && key.userVerification === "required"
    ? value as CeremonyOptions<AuthenticationJSON> : null;
}

export function parseInitialOperatorOptions(value: unknown, mode: "initial" | "recovery" = "initial"): CeremonyOptions<RegistrationJSON> | null {
  const key = ceremonyKey(value);
  const rp = object(key?.rp);
  const selection = object(key?.authenticatorSelection);
  const user = object(key?.user);
  return rp?.id === "localhost" && selection?.userVerification === "required" &&
    selection.residentKey === "required" && (mode === "initial" ? isIdentityCredential(user?.id) : mode === "recovery" && recoveryHandle(user?.id))
    ? value as CeremonyOptions<RegistrationJSON> : null;
}

function recoveryHandle(value: unknown): boolean {
  return canonicalBinary(value, 16, 64);
}

function validCredential(value: unknown): value is Record<string, unknown> {
  const credential = object(value);
  return credential?.type === "public-key" &&
    typeof credential.id === "string" && credential.id.length > 0 && credential.id.length <= 2048 &&
    typeof credential.rawId === "string" && credential.rawId.length > 0 && credential.rawId.length <= 2048 &&
    object(credential.response) !== null;
}

export function validAssertion(value: unknown): value is { ceremonyId: string; credential: Record<string, unknown> } {
  const body = object(value);
  return exact(body, ["ceremonyId", "credential"]) && isIdentityCredential(body.ceremonyId) && validCredential(body.credential);
}

export function validInitialOperatorPayload(value: unknown, finish: boolean): boolean {
  const body = object(value);
  if (!exact(body, finish ? ["proof", "ceremonyId", "credential"] : ["proof"]) || !isIdentityCredential(body.proof)) return false;
  return !finish || isIdentityCredential(body.ceremonyId) && validCredential(body.credential);
}
