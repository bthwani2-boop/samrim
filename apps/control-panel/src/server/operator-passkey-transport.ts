import { identityOperations, type OperatorPermissionChange } from "@bthwani/identity";
import { type OperatorPermission, operatorPermissions } from "../features/session/operator-permissions.ts";
import type { OperatorPasskeyConfig } from "./operator-passkey-config.ts";

const limits = { owner: 5000, assertion: 2000, empty: 1000, json: 65536 } as const;
type OwnerOperation = Readonly<{ method: string; path: string }>;
type BodyPolicy = Readonly<{ maxBytes: number; timeoutMs: number; mode: "owner-json" | "request" | "empty" }>;
type BodyFrame = Readonly<{ limit: number; declared: number | null }>;

export function operatorPermissionOperation(permission: OperatorPermission): OwnerOperation {
  const operation = identityOperations.getEffectiveOperatorPermission;
  return { method: operation.method, path: operation.path.replace("{permission}", permission) };
}

function operationKey(operation: OwnerOperation): string {
  return operation.method + " " + operation.path;
}

const ownerOperations = new Map<string, number>([
  [operationKey(identityOperations.beginOperatorPasskeyAuthentication), 200],
  [operationKey(identityOperations.finishOperatorPasskeyAuthentication), 200],
  [operationKey(identityOperations.beginInitialOperatorPasskeyRegistration), 200],
  [operationKey(identityOperations.finishInitialOperatorPasskeyRegistration), 201],
  [operationKey(identityOperations.beginExistingOperatorPasskeyRecovery), 200],
  [operationKey(identityOperations.finishExistingOperatorPasskeyRecovery), 200],
  [operationKey(identityOperations.getVerifiedIdentitySession), 200],
  [operationKey(identityOperations.revokeCurrentIdentitySession), 204],
  ...operatorPermissions.map(permission => [operationKey(operatorPermissionOperation(permission)), 200] as const),
]);

// Cleanup must never delay the caller or replace the authoritative outcome.
async function discard(acquire: () => { cancel(): Promise<void> } | null): Promise<void> {
  try {
    await acquire()?.cancel();
  } catch {
    // A noncooperative source is already rejected.
  }
}

function discardResponse(response: Response): void {
  void discard(() => {
    const body = response.body;
    return body && !body.locked ? body : null;
  });
}

function privateReply(headers: Headers): boolean {
  return headers.get("cache-control")?.split(",")
    .some(directive => directive.trim().toLowerCase() === "no-store") ?? false;
}

// One representation frame for every bounded Operator request and owner
// response. Do not normalize compressed content or conflicting declarations.
function bodyFrame(headers: Headers, policy: BodyPolicy): BodyFrame {
  if (!Number.isSafeInteger(policy.maxBytes) || policy.maxBytes < 0 || policy.maxBytes > limits.json) {
    throw new Error("Invalid body limit");
  }
  const length = headers.get("content-length");
  const transfer = headers.get("transfer-encoding");
  const encoding = headers.get("content-encoding");
  if ((encoding !== null && encoding.toLowerCase() !== "identity") ||
      (transfer !== null && (length !== null || transfer.toLowerCase() !== "chunked"))) {
    throw new Error("Unexpected body encoding");
  }
  const declared = length === null ? null : Number(length);
  if (length !== null && (!/^[0-9]+$/.test(length) || declared === null ||
      !Number.isSafeInteger(declared) || declared > policy.maxBytes)) {
    throw new Error("Unexpected body length");
  }
  if (policy.mode === "empty" && (transfer !== null || (declared !== null && declared !== 0))) {
    throw new Error("Unexpected empty body declaration");
  }
  if (policy.mode === "owner-json" && (!privateReply(headers) ||
      headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json")) {
    throw new Error("Unexpected owner representation");
  }
  return { limit: declared ?? policy.maxBytes, declared };
}

export async function operatorIdentityRequest(
  config: OperatorPasskeyConfig,
  operation: OwnerOperation,
  init: Omit<RequestInit, "method">,
): Promise<Response> {
  const expected = ownerOperations.get(operationKey(operation));
  if (expected === undefined) throw new Error("Unexpected Identity owner operation");
  const response = await fetch(config.identityOrigin + operation.path, {
    ...init,
    method: operation.method,
    credentials: "omit",
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(limits.owner),
  });
  if (response.status !== expected) {
    discardResponse(response);
  } else if (expected === 204) {
    try {
      bodyFrame(response.headers, { maxBytes: 0, timeoutMs: limits.empty, mode: "empty" });
      if (!privateReply(response.headers) || response.body !== null) {
        throw new Error("Unexpected Identity empty receipt");
      }
    } catch (cause) {
      throw new Error("Unexpected Identity empty receipt", { cause });
    } finally {
      discardResponse(response);
    }
  }
  return response;
}

// The acquired reader owns cancellation and release on every exit. Never
// allocate or consume beyond the admitted frame; verify the exact byte count
// when a length was declared. Both deadlines and declared limits are bounded.
async function admittedBytes(message: Request | Response, policy: BodyPolicy): Promise<Uint8Array> {
  const reader = message.body?.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let complete = false;
  try {
    const frame = bodyFrame(message.headers, policy);
    if (!reader) {
      if (policy.mode !== "empty") throw new Error("Missing body");
      return new Uint8Array(0);
    }
    const expires = performance.now() + policy.timeoutMs;
    const consume = async (): Promise<Uint8Array> => {
      const buffer = new Uint8Array(frame.limit);
      let size = 0;
      for (;;) {
        if (performance.now() >= expires) throw new Error("Body read deadline exceeded");
        const { done, value } = await reader.read();
        if (done) {
          if (frame.declared !== null && frame.declared !== size) throw new Error("Body length mismatch");
          return buffer.subarray(0, size);
        }
        if (policy.mode === "empty" || value.byteLength > buffer.length - size) {
          throw new Error("Unexpected body size");
        }
        buffer.set(value, size);
        size += value.byteLength;
      }
    };
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Body read deadline exceeded")), policy.timeoutMs);
    });
    const bytes = await Promise.race([consume(), deadline]);
    complete = true;
    return bytes;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (reader) {
      if (!complete) void discard(() => reader);
      reader.releaseLock();
    }
  }
}

function decode(bytes: Uint8Array): string {
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  if (text.startsWith("\uFEFF")) throw new Error("Unexpected byte order mark");
  return text;
}

export async function boundedResponseJSON(response: Response): Promise<unknown> {
  return JSON.parse(decode(await admittedBytes(response, {
    maxBytes: limits.json, timeoutMs: limits.owner, mode: "owner-json",
  })));
}

export async function boundedRequestBody(request: Request, maxBytes: number = limits.json): Promise<string | null> {
  try {
    const bytes = await admittedBytes(request, { maxBytes, timeoutMs: limits.assertion, mode: "request" });
    return bytes.byteLength === 0 ? null : decode(bytes);
  } catch {
    return null;
  }
}

export async function isEmptyRequestBody(request: Request): Promise<boolean> {
  try {
    await admittedBytes(request, { maxBytes: 0, timeoutMs: limits.empty, mode: "empty" });
    return true;
  } catch {
    return false;
  }
}

// URLSearchParams implements tolerant web form decoding. Before it can
// replace invalid UTF-8 or discard empty fields, admit the exact wire
// representation. Identity remains the authority for command semantics.
export async function boundedOperatorPermissionCommand(request: Request): Promise<OperatorPermissionChange | null> {
  const raw = await boundedRequestBody(request, 8192);
  if (!raw || raw.startsWith("?")) return null;
  const segments = raw.split("&");
  if (segments.length !== 4 || segments.some(segment => segment.indexOf("=") < 1)) return null;
  try {
    decodeURIComponent(raw);
  } catch {
    return null;
  }
  const fields = new URLSearchParams(raw);
  const state = fields.get("state");
  const version = fields.get("expectedVersion");
  const operationId = fields.get("operationId");
  const reason = fields.get("reason");
  if (fields.size !== 4 || (state !== "ACTIVE" && state !== "REVOKED") ||
      version === null || !/^(0|[1-9][0-9]{0,15})$/.test(version) ||
      operationId === null || reason === null) return null;
  const expectedVersion = Number(version);
  if (!Number.isSafeInteger(expectedVersion) || expectedVersion >= Number.MAX_SAFE_INTEGER) return null;
  return { state, expectedVersion, operationId, reason };
}
