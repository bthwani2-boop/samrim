import { createHttpDeadline, decodeHTTPText, discardResponse, type HttpDeadline, parseJSONDocument, readBoundedBody } from "@bthwani/http-json";
import { identityOperations } from "./generated/identity-operations.ts";
import type { IdentityRole } from "./identity-evidence.ts";
import { isIdentityCredential, isOperatorActorId } from "./identity-evidence.ts";
import { type IdentityOperatorPermission, identityOperatorPermissions } from "./operator-permission-evidence.ts";
import { type BrowserOwnerOperation, browserOwnerOperationAdmits, browserRoleOrigin, endpoint } from "./owner-endpoint.ts";
import { IdentityClientError, type Method, ownerRefusal } from "./owner-response.ts";

type Payload = Record<string, string | number>;
type BrowserPayload = Payload | { ceremonyId: string; credential: Record<string, unknown>; proof?: string };
type Representation = "json" | "empty";
type BrowserOperation = "beginBrowserOperatorBootstrap" | "finishBrowserOperatorBootstrap" | "beginBrowserOperatorRecovery" | "finishBrowserOperatorRecovery" | "reviewBrowserOriginalOperatorPermissions" | "manageBrowserOriginalOperatorPermission" | "getBrowserOperatorAccess" | "getBrowserSession" | "verifyBrowserPhoneSession" | "beginBrowserOperatorPasskey" | "finishBrowserOperatorPasskey" | "renewBrowserSession" | "revokeBrowserSession" | "issueBrowserOwnerGrant";

type RequestScope = Readonly<{
  signal: AbortSignal;
  caller: AbortSignal | undefined;
  mutation: boolean;
  deadline: HttpDeadline;
}>;

const responseByteLimit = 16_384;
const responseBodyBudget = 5_000;

function requestBudget(method: Method, path: string, cleanup: boolean): number {
  const operations = identityOperations;
  if (method === "DELETE" && path === operations.revokePersistentIdentitySession.path) {
    return cleanup ? 2_000 : 5_000;
  }
  if ((method === "GET" && path === operations.getVerifiedIdentitySession.path) ||
      (method === "POST" && path === operations.establishPersistentIdentitySession.path)) return 5_000;
  return 10_000;
}

function interrupted(scope: RequestScope): IdentityClientError {
  return new IdentityClientError(0, scope.mutation ? "OPERATION_RESULT_UNKNOWN" :
    scope.caller?.aborted ? "OWNER_RESPONSE_STALE" : "OWNER_NETWORK_UNAVAILABLE");
}

function invalidReply(scope: RequestScope): IdentityClientError {
  return new IdentityClientError(502, scope.mutation ? "OPERATION_RESULT_UNKNOWN" : "OWNER_RESPONSE_INVALID");
}

// The complete owner exchange has one monotonic lifetime. The timer wakes
// stalled IO; a queued timer alone cannot establish that a receipt is current.
function current(scope: RequestScope): boolean {
  return !scope.signal.aborted && !scope.caller?.aborted && scope.deadline.remaining() > 0;
}

function assertCurrent(scope: RequestScope): void {
  if (!current(scope)) throw interrupted(scope);
}

async function receive(
  reply: Response, representation: Representation, scope: RequestScope,
  bearerRefusal: boolean,
): Promise<unknown> {
  return readBoundedBody(reply, {
    mode: representation, maxBytes: representation === "empty" ? 0 : responseByteLimit,
    timeoutMs: responseBodyBudget, deadline: scope.deadline, signal: scope.signal,
    allowEncoded: true, boundEncoded: true, canonicalEmptyLength: true, allowEmptyChunks: true,
    admitHeaders(headers) {
      // The original contract defines an exact challenge on authenticated
      // 401 replies. Anonymous proof verification has its own error contract.
      if (headers.get("Cache-Control")?.toLowerCase() !== "no-store" ||
          (bearerRefusal && headers.get("WWW-Authenticate") !== 'Bearer realm="identity"')) {
        throw new Error("Invalid owner representation");
      }
    },
  }, bytes => representation === "empty" ? undefined : parseJSONDocument(decodeHTTPText(bytes), "integer"));
}

async function dispatch(
  target: URL, method: Method, bearer: string | null, payload: BrowserPayload | undefined, scope: RequestScope,
  sessionContext?: string, browser = false, grantOperation?: BrowserOwnerOperation,
): Promise<Response> {
  assertCurrent(scope);
  let stop: (() => void) | undefined;
  const stopped = new Promise<never>((_resolve, reject) => {
    stop = () => reject(interrupted(scope));
    scope.signal.addEventListener("abort", stop, { once: true });
  });
  try {
    return await Promise.race([Promise.resolve().then(async () => {
      assertCurrent(scope);
      // Expo's installed native global uses expo/fetch; explicit request
      // metadata also reaches transports which do not implement Request.cache.
      const response = await fetch(target.toString(), {
        method, signal: scope.signal, redirect: "error", credentials: browser ? "include" : "omit", cache: "no-store",
        ...(browser ? { mode: "cors" as const } : {}),
        headers: {
          Accept: "application/json", "Cache-Control": "no-store",
          ...(browser ? { "X-Bthwani-Session": "1" } : {}),
          ...(bearer === null ? {} : { Authorization: "Bearer " + bearer }),
          ...(!browser && method === "GET" && target.pathname === identityOperations.getVerifiedIdentitySession.path
            ? { "X-Session-View": "persistent" } : {}),
          ...(sessionContext === undefined ? {} : { "X-Session-Context": sessionContext }),
          ...(grantOperation === undefined ? {} : { "X-Bthwani-Owner-Operation": grantOperation }),
          ...(payload === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      });
      if (!current(scope)) {
        discardResponse(response);
        throw interrupted(scope);
      }
      return response;
    }), stopped]);
  } catch {
    throw interrupted(scope);
  } finally {
    if (stop) scope.signal.removeEventListener("abort", stop);
  }
}

async function admit(reply: Response, expectedStatus: number, scope: RequestScope, path: string, method: Method, authenticated: boolean, contextBound: boolean): Promise<unknown> {
  if (!current(scope)) {
    discardResponse(reply);
    throw interrupted(scope);
  }
  const status = reply.status;
  if (status === expectedStatus) {
    try {
      const data = await receive(reply, expectedStatus === 204 ? "empty" : "json", scope, false);
      assertCurrent(scope);
      return data;
    } catch {
      throw current(scope) ? invalidReply(scope) : interrupted(scope);
    }
  }
  if (reply.ok) {
    discardResponse(reply);
    assertCurrent(scope);
    throw invalidReply(scope);
  }
  // A mutation may already have committed after a server failure, and an
  // uncontracted refusal cannot establish an outcome. Neither needs a body.
  const refusal = scope.mutation && status >= 500 ? undefined : ownerRefusal(path, method, status, contextBound);
  let code: string | undefined;
  if (refusal) {
    try {
      code = refusal(await receive(reply, "json", scope, authenticated && status === 401));
    } catch { /* An unavailable representation cannot establish a refusal. */ }
  } else {
    discardResponse(reply);
  }
  assertCurrent(scope);
  if (scope.mutation && status >= 500) throw new IdentityClientError(status, "OPERATION_RESULT_UNKNOWN");
  if (code !== undefined) throw new IdentityClientError(status, code, reply.headers.get("Retry-After"));
  if (status >= 500) throw new IdentityClientError(503, "OWNER_REQUEST_FAILED");
  throw invalidReply(scope);
}

export async function ownerRequest(
  baseUrl: string, path: string, bearer: string | null,
  method: Method, expectedStatus: number, caller?: AbortSignal,
  payload?: Payload, cleanup = false, sessionContext?: string,
): Promise<unknown> {
  if (bearer !== null && !isIdentityCredential(bearer)) {
    throw new IdentityClientError(401, "UNAUTHORIZED");
  }
  if (sessionContext !== undefined && (path !== identityOperations.revokePersistentIdentitySession.path || (method !== "DELETE" && method !== "POST"))) {
    throw new IdentityClientError(400, "INVALID_REQUEST");
  }
  if (typeof path === "string" && path.startsWith("/v1/browser/")) throw new IdentityClientError(0, "IDENTITY_ENDPOINT_UNSAFE");
  return exchange(endpoint(baseUrl, path, method, bearer), path, bearer, method, expectedStatus, caller, payload, cleanup, sessionContext);
}

/** Cookie transport selects only the generated browser operations on the
 * exact current role host. Native ownerRequest cannot select this transport.
 */
type BrowserPermissionTarget = Readonly<{ actorId: string; permission?: IdentityOperatorPermission }>;

export function browserSessionOwnerRequest(
  baseUrl: string, role: IdentityRole, operation: BrowserOperation, caller?: AbortSignal,
  payload?: BrowserPayload, sessionContext?: string, grantOperation?: BrowserOwnerOperation,
  permissionTarget?: BrowserPermissionTarget,
): Promise<unknown> {
  const origin = browserRoleOrigin(baseUrl, role);
  if (origin === null) throw new IdentityClientError(0, "IDENTITY_ENDPOINT_UNSAFE");
  const enrollment = operation === "beginBrowserOperatorBootstrap" || operation === "finishBrowserOperatorBootstrap" || operation === "beginBrowserOperatorRecovery" || operation === "finishBrowserOperatorRecovery";
  if (!enrollment && operation !== "getBrowserOperatorAccess" && operation !== "getBrowserSession" && operation !== "verifyBrowserPhoneSession" &&
      operation !== "renewBrowserSession" && operation !== "revokeBrowserSession" &&
      operation !== "issueBrowserOwnerGrant" && operation !== "beginBrowserOperatorPasskey" && operation !== "finishBrowserOperatorPasskey" &&
      operation !== "reviewBrowserOriginalOperatorPermissions" && operation !== "manageBrowserOriginalOperatorPermission") {
    throw new IdentityClientError(400, "INVALID_REQUEST");
  }
  const passkey = operation === "beginBrowserOperatorPasskey" || operation === "finishBrowserOperatorPasskey";
  const permissionChange = operation === "manageBrowserOriginalOperatorPermission";
  const permissionAdmin = permissionChange || operation === "reviewBrowserOriginalOperatorPermissions";
  const operatorAccess = operation === "getBrowserOperatorAccess" || permissionAdmin;
  const familyRequired = operatorAccess || operation === "issueBrowserOwnerGrant";
  if ((operatorAccess && role !== "operator") || (familyRequired && sessionContext === undefined) ||
      ((passkey || enrollment) && role !== "operator") || (role === "operator" && operation === "verifyBrowserPhoneSession") ||
      (payload !== undefined) !== (enrollment || permissionChange || operation === "verifyBrowserPhoneSession" || operation === "finishBrowserOperatorPasskey") ||
      (sessionContext !== undefined && !familyRequired && operation !== "renewBrowserSession" && operation !== "revokeBrowserSession") ||
      (operation === "issueBrowserOwnerGrant" && !browserOwnerOperationAdmits(grantOperation, role)) ||
      (grantOperation !== undefined && operation !== "issueBrowserOwnerGrant") ||
      (permissionTarget !== undefined) !== permissionAdmin) throw new IdentityClientError(400, "INVALID_REQUEST");
  const { method, path: template } = identityOperations[operation];
  let path: string = template;
  if (permissionAdmin) {
    if (!permissionTarget || !isOperatorActorId(permissionTarget.actorId) ||
        (permissionChange ? !identityOperatorPermissions.some(value => value === permissionTarget.permission) : permissionTarget.permission !== undefined)) {
      throw new IdentityClientError(400, "INVALID_REQUEST");
    }
    path = template.replace("{actorId}", permissionTarget.actorId);
    if (permissionChange && permissionTarget.permission !== undefined) path = path.replace("{permission}", permissionTarget.permission);
  }
  return exchange(new URL(path, origin), path, null, method, operation === "revokeBrowserSession" ? 204 : operation === "finishBrowserOperatorBootstrap" ? 201 : 200,
    caller, payload, false, sessionContext, true, grantOperation);
}

async function exchange(
  target: URL, path: string, bearer: string | null, method: Method, expectedStatus: number, caller?: AbortSignal,
  payload?: BrowserPayload, cleanup = false, sessionContext?: string, browser = false, grantOperation?: BrowserOwnerOperation,
): Promise<unknown> {
  const lifetime = new AbortController();
  const budget = requestBudget(method, path, cleanup);
  const scope: RequestScope = {
    signal: lifetime.signal, caller, mutation: method !== "GET", deadline: createHttpDeadline(budget),
  };
  const stop = () => lifetime.abort();
  caller?.addEventListener("abort", stop, { once: true });
  if (caller?.aborted) stop();
  const deadline = setTimeout(stop, budget);
  let outcome: { ok: true; value: unknown } | { ok: false; error: unknown };
  try {
    const reply = await dispatch(target, method, bearer, payload, scope, sessionContext, browser, grantOperation);
    const value = await admit(reply, expectedStatus, scope, path, method, bearer !== null, sessionContext !== undefined);
    outcome = { ok: true, value };
  } catch (error) {
    outcome = { ok: false, error };
  } finally {
    clearTimeout(deadline);
    caller?.removeEventListener("abort", stop);
  }
  // Both receipts and exact owner denials require a current exchange
  // after cleanup. An interrupted mutation has an unknown result.
  if (!current(scope)) {
    if (!lifetime.signal.aborted) stop();
    throw interrupted(scope);
  }
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}
