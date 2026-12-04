import { decodeHTTPText, discardResponse, parseJSONDocument, readBoundedBody } from "@bthwani/http-json";
import {
  type IssuedRoleSession,
  identitySessionExpiryMilliseconds,
  isIdentityCredential,
  parseIssuedIdentitySession,
  parseVerifiedIdentitySession,
  type VerifiedIdentitySession,
} from "@bthwani/identity";

type CeremonyOptions<T> = Readonly<{ ceremonyId: string; options: { publicKey: T } }>;
type AuthenticationJSON = Parameters<typeof PublicKeyCredential.parseRequestOptionsFromJSON>[0];
type RegistrationJSON = Parameters<typeof PublicKeyCredential.parseCreationOptionsFromJSON>[0];

export function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function exact(value: Record<string, unknown> | null, keys: readonly string[]): value is Record<string, unknown> {
  return value !== null && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

// Identity admits at least 32 challenge bytes. Use native base64 operations
// to reject noncanonical aliases before the browser's WebAuthn conversion.
function validChallenge(value: unknown): value is string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{43,1024}$/.test(value)) return false;
  try {
    const binary = atob(value.replaceAll("-", "+").replaceAll("_", "/"));
    return binary.length >= 32 &&
      btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "") === value;
  } catch {
    return false;
  }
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

export function parseInitialOperatorOptions(value: unknown): CeremonyOptions<RegistrationJSON> | null {
  const key = ceremonyKey(value);
  const rp = object(key?.rp);
  const selection = object(key?.authenticatorSelection);
  const user = object(key?.user);
  return rp?.id === "localhost" && selection?.userVerification === "required" &&
    selection.residentKey === "required" && isIdentityCredential(user?.id)
    ? value as CeremonyOptions<RegistrationJSON> : null;
}

export type IssuedOperatorToken = IssuedRoleSession;
export type VerifiedOperatorPrincipal = VerifiedIdentitySession & { role: "operator" };

// Identity owns exact calendar, token and principal semantics.
// This rounding is only for browser cookie delivery.
export function cookieLifetimeSeconds(value: string, now = Date.now()): number {
  const expiry = identitySessionExpiryMilliseconds(value);
  return expiry === null ? 0 : Math.max(0, Math.min(1800, Math.floor((expiry - now) / 1000)));
}

export function parseIssuedOperatorToken(value: unknown): IssuedOperatorToken | null {
  try {
    const issued = parseIssuedIdentitySession(value);
    const expiry = identitySessionExpiryMilliseconds(issued.sessionExpiresAt);
    const lifetime = expiry === null ? 0 : expiry - Date.now();
    if (lifetime <= 0 || lifetime > 31 * 60 * 1000) return null;
    return issued;
  } catch {
    return null;
  }
}

export function parseVerifiedOperatorPrincipal(value: unknown, token: IssuedOperatorToken): VerifiedOperatorPrincipal | null {
  try {
    const principal = parseVerifiedIdentitySession(value);
    if (principal.role !== "operator" ||
        identitySessionExpiryMilliseconds(principal.sessionExpiresAt) !== identitySessionExpiryMilliseconds(token.sessionExpiresAt) ||
        cookieLifetimeSeconds(principal.sessionExpiresAt) <= 0) return null;
    return { actorId: principal.actorId, role: "operator", sessionExpiresAt: principal.sessionExpiresAt };
  } catch {
    return null;
  }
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

type PasskeyPath = "options" | "authentication" | "bootstrap/options" | "bootstrap" | "recovery/options" | "recovery";
type PasskeyReply = Readonly<{ status: number; document: unknown }>;

/** Admit the private browser receipt before interpreting any ceremony outcome. */
export async function readOperatorPasskeyReply(response: Response, signal: AbortSignal, expiresAt: number): Promise<PasskeyReply> {
  try {
    if (response.redirected || signal.aborted || !(performance.now() < expiresAt)) throw new Error("INVALID_PASSKEY_REPLY");
    const document = await readBoundedBody(response, {
      mode: "json", maxBytes: 65536, timeoutMs: 5000, signal, expiresAt, allowEncoded: true,
      admitHeaders(headers) {
        const directives = headers.get("Cache-Control")?.split(",").map(value => value.trim().toLowerCase());
        if (!directives?.includes("no-store") ||
            directives.some(value => !["private", "no-store", "max-age=0"].includes(value))) {
          throw new Error("INVALID_PASSKEY_REPLY");
        }
      },
    }, bytes => parseJSONDocument(decodeHTTPText(bytes)));
    if (signal.aborted || !(performance.now() < expiresAt)) throw new Error("INVALID_PASSKEY_REPLY");
    return { status: response.status, document };
  } finally {
    discardResponse(response);
  }
}

export async function requestOperatorPasskey(path: PasskeyPath, body?: object): Promise<PasskeyReply> {
  const expiresAt = performance.now() + 45_000;
  const signal = AbortSignal.timeout(45_000);
  const response = await fetch("/api/auth/passkey/" + path, {
    method: "POST", credentials: "same-origin", cache: "no-store", redirect: "error", signal,
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  return readOperatorPasskeyReply(response, signal, expiresAt);
}

/** Only exact receipts settle the presentation; an unknown effect must not be retried. */
export function classifyPasskeyReceipt(reply: PasskeyReply, outcome: "registered" | "recovered" | "authenticated"): "confirmed" | "rejected" | "unknown" {
  const value = object(reply.document);
  if (reply.status === (outcome === "registered" ? 201 : 200) && exact(value, [outcome]) && value[outcome] === true) return "confirmed";
  if (exact(value, ["code"]) && ((reply.status === 400 && value.code === "INVALID_REQUEST") ||
      (reply.status === 401 && value.code === "UNAUTHORIZED"))) return "rejected";
  return "unknown";
}
