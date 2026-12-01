import { admitsJSONMediaType, parseJSONDocument } from "@bthwani/http-json";
import { identityOperations, type OperatorPermissionChange } from "@bthwani/identity";
import type { OperatorPasskeyConfig } from "./operator-passkey-config.ts";

const limits = { owner: 5000, assertion: 2000, empty: 1000, json: 65536 } as const;
type OwnerOperation = Readonly<{ method: string; path: string }>;
type BodyPolicy = Readonly<{ maxBytes: number; timeoutMs: number; mode: "owner-json" | "request-json" | "request-form" | "empty" }>;
type BodyFrame = Readonly<{ limit: number; declared: number | null }>;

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
  [operationKey(identityOperations.revokeCurrentIdentitySession), 204],
]);

// A rejected stream must never delay the caller. Finalization is best
// effort even when an adapter throws synchronously or rejects cancellation.
function cancelStream(stream: { cancel(): Promise<void> }): void {
  let cancellation: Promise<void>;
  try {
    cancellation = stream.cancel();
  } catch {
    // The source cannot change the established outcome.
    return;
  }
  void cancellation.catch(() => {});
}

function discardResponse(response: Response): void {
  try {
    const body = response.body;
    if (body && !body.locked) cancelStream(body);
  } catch {
    // The response is not admitted.
  }
}

function finalizeReader(reader: ReadableStreamDefaultReader<Uint8Array>, ended: boolean): void {
  if (!ended) cancelStream(reader);
  try {
    reader.releaseLock();
  } catch {
    // An adapter cleanup failure cannot replace established byte evidence.
  }
}
function privateReply(headers: Headers): boolean {
  return headers.get("cache-control")?.split(",")
    .some(directive => directive.trim().toLowerCase() === "no-store") ?? false;
}

export function admitsOperatorPermissionForm(headers: Headers): boolean {
  const media = headers.get("Content-Type");
  return media !== null && /^application\/x-www-form-urlencoded(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:utf-8|"utf-8"))?$/i.test(media);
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
  if ((policy.mode === "owner-json" && !privateReply(headers)) ||
      ((policy.mode === "owner-json" || policy.mode === "request-json") && !admitsJSONMediaType(headers)) ||
      (policy.mode === "request-form" && !admitsOperatorPermissionForm(headers))) {
    throw new Error("Unexpected body representation");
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

// A single bounded byte lifetime serves raw requests, empty commands and
// private owner JSON. A completed stream is distinct from valid content.
async function admittedBytes(message: Request | Response, policy: BodyPolicy): Promise<Uint8Array> {
  let body: ReadableStream<Uint8Array> | null = null;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let ended = false;
  let stopped = false;
  try {
    body = message.body;
    const frame = bodyFrame(message.headers, policy);
    if (!body) {
      if (policy.mode !== "empty") throw new Error("Missing body");
      return new Uint8Array(0);
    }
    if (body.locked) throw new Error("Body already owned");
    const acquired = body.getReader();
    reader = acquired;
    const expires = performance.now() + policy.timeoutMs;
    const assertCurrent = () => {
      if (stopped || performance.now() >= expires) throw new Error("Body read deadline exceeded");
    };
    const consume = async (): Promise<Uint8Array> => {
      const buffer = new Uint8Array(frame.limit);
      let size = 0;
      for (;;) {
        assertCurrent();
        const { done, value } = await acquired.read();
        assertCurrent();
        if (done) {
          ended = true;
          if (frame.declared !== null && frame.declared !== size) throw new Error("Body length mismatch");
          return buffer.subarray(0, size);
        }
        if (!(value instanceof Uint8Array) || policy.mode === "empty" || value.byteLength > buffer.length - size) {
          throw new Error("Unexpected body size or type");
        }
        buffer.set(value, size);
        size += value.byteLength;
      }
    };
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        stopped = true;
        reject(new Error("Body read deadline exceeded"));
      }, policy.timeoutMs);
    });
    return await Promise.race([consume(), deadline]);
  } finally {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
    if (reader) finalizeReader(reader, ended);
    else if (body && !body.locked) cancelStream(body);
  }
}
function decode(bytes: Uint8Array): string {
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  if (text.startsWith("\uFEFF")) throw new Error("Unexpected byte order mark");
  return text;
}

export async function boundedResponseJSON(response: Response): Promise<unknown> {
  return parseJSONDocument(decode(await admittedBytes(response, {
    maxBytes: limits.json, timeoutMs: limits.owner, mode: "owner-json",
  })));
}

async function readRequestText(request: Request, maxBytes: number, mode: "request-json" | "request-form"): Promise<string | null> {
  try {
    const bytes = await admittedBytes(request, { maxBytes, timeoutMs: limits.assertion, mode });
    return bytes.byteLength === 0 ? null : decode(bytes);
  } catch {
    return null;
  }
}

export function boundedRequestBody(request: Request, maxBytes: number = limits.json): Promise<string | null> {
  return readRequestText(request, maxBytes, "request-json");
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
  const raw = await readRequestText(request, 8192, "request-form");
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
