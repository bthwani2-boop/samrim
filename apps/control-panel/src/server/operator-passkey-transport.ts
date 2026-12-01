import { decodeHTTPText, discardResponse, parseJSONDocument, readBoundedBody } from "@bthwani/http-json";
import { identityOperations, type OperatorPermissionChange } from "@bthwani/identity";
import type { OperatorPasskeyConfig } from "./operator-passkey-config.ts";

const limits = { owner: 5000, assertion: 2000, empty: 1000, json: 65536 } as const;
type OwnerOperation = Readonly<{ method: string; path: string }>;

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

function privateReply(headers: Headers): boolean {
  return headers.get("cache-control")?.split(",")
    .some(directive => directive.trim().toLowerCase() === "no-store") ?? false;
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
      await readBoundedBody(response, { mode: "empty", maxBytes: 0, timeoutMs: limits.empty, requireNullBody: true,
        admitHeaders(headers) { if (!privateReply(headers)) throw new Error("Unexpected Identity empty receipt"); },
      }, () => undefined);
    } catch (cause) {
      throw new Error("Unexpected Identity empty receipt", { cause });
    }
  }
  return response;
}

export async function boundedResponseJSON(response: Response): Promise<unknown> {
  return readBoundedBody(response, { mode: "json", maxBytes: limits.json, timeoutMs: limits.owner,
    admitHeaders(headers) { if (!privateReply(headers)) throw new Error("Unexpected body representation"); },
  }, bytes => parseJSONDocument(decodeHTTPText(bytes)));
}

async function readRequestText(request: Request, maxBytes: number, mode: "json" | "form"): Promise<string | null> {
  try {
    return await readBoundedBody(request, { mode, maxBytes, timeoutMs: limits.assertion, signal: request.signal,
      admitHeaders() { if (maxBytes > limits.json) throw new Error("Invalid body limit"); },
    }, bytes => bytes.byteLength === 0 ? null : decodeHTTPText(bytes));
  } catch { return null; }
}

export function boundedRequestBody(request: Request, maxBytes: number = limits.json): Promise<string | null> {
  return readRequestText(request, maxBytes, "json");
}

export async function isEmptyRequestBody(request: Request): Promise<boolean> {
  try {
    return await readBoundedBody(request, { mode: "empty", maxBytes: 0, timeoutMs: limits.empty, signal: request.signal }, () => true);
  } catch { return false; }
}

// URLSearchParams implements tolerant web form decoding. Before it can
// replace invalid UTF-8 or discard empty fields, admit the exact wire
// representation. Identity remains the authority for command semantics.
export async function boundedOperatorPermissionCommand(request: Request): Promise<OperatorPermissionChange | null> {
  const raw = await readRequestText(request, 8192, "form");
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
