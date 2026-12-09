import { captureJsonRecord, createHttpDeadline, decodeHTTPText, discardResponse, HttpBodyError, type HttpDeadline, parseJSONDocument, readBoundedBody } from "@bthwani/http-json";
import { WltReadError } from "./errors.ts";
import { admitRequest } from "./request-admission.ts";

export const financialExchangeBudgetMs = 12_000;

// These are the common WLT owner rejection codes, as emitted by the Go
// failure boundary and declared in the owner Error schemas. A status alone
// is never authenticated rejection evidence.
export function commonOwnerRejectionCode(status: number): string | undefined {
  switch (status) {
    case 400: return "INVALID_REQUEST";
    case 401: return "UNAUTHORIZED";
    case 403: return "FORBIDDEN";
    default: return undefined;
  }
}
const readStatuses = [200, 400, 401, 403] as const;
const commandStatuses = [...readStatuses, 409] as const;

// The shared parser owns wire syntax, Unicode and exact integer admission.
// WLT additionally requires an object; whole-YER amounts remain strings.
function admitDocument(text: string): unknown {
  const document = parseJSONDocument(text, "integer");
  if (!document || typeof document !== "object" || Array.isArray(document)) {
    throw new WltReadError(502);
  }
  return document;
}

// The one request lifetime includes dispatch, metadata, reader acquisition,
// every read, decoding and domain settlement. A queued timer alone cannot establish freshness.
type ExchangeLifetime = {
  signal: AbortSignal;
  deadline: HttpDeadline;
  assertCurrent: () => void;
};

// Bind every financial reply to its admitted HTTP status and owner metadata.
// A 401 is definitive only in WLT's contracted bearer protection space.
function admitOwnerResponseHeaders(status: number, headers: Headers, statuses: readonly number[]): void {
  if (!statuses.includes(status) || headers.get("Cache-Control")?.toLowerCase() !== "no-store") {
    throw new WltReadError(503);
  }
  if (status === 401 && headers.get("WWW-Authenticate") !== 'Bearer realm="wlt"') {
    throw new WltReadError(502);
  }
}

async function consumeResponse(response: Response, limit: number, lifetime: ExchangeLifetime,
  statuses: readonly number[]): Promise<{ status: number; value: unknown }> {
  let status = 0;
  try {
    return await readBoundedBody(response, {
      mode: "json", maxBytes: limit, timeoutMs: financialExchangeBudgetMs, deadline: lifetime.deadline, signal: lifetime.signal,
      admitHeaders(headers) {
        // Capture the status once inside bounded body admission so a failing
        // native metadata accessor still releases the original body.
        status = response.status;
        admitOwnerResponseHeaders(status, headers, statuses);
      },
    }, bytes => ({ status, value: admitDocument(decodeHTTPText(bytes)) }));
  } catch (error) {
    lifetime.assertCurrent();
    if (error instanceof HttpBodyError) {
      if (error.kind === "cancelled" || error.kind === "deadline") throw new WltReadError(503);
      if (error.kind === "media" && !error.jsonMedia) throw new WltReadError(503);
    }
    throw error instanceof WltReadError ? error : new WltReadError(502);
  }
}

export async function readOwner<T>(origin: string, bearer: string, method: "GET", path: string,
  signal: AbortSignal, project: (value: unknown) => T, cursor?: string): Promise<T> {
  if (method !== "GET") throw new WltReadError(503);
  return readAdmittedOwner(admitRequest(origin, bearer, "GET", path, cursor), signal, project);
}

export async function readBrowserOwner<T>(origin: string, grant: string, role: "customer" | "captain" | "merchant" | "operator",
  path: string, signal: AbortSignal, project: (value: unknown) => T, cursor?: string, dispatch?: () => void): Promise<T> {
  return readAdmittedOwner(admitRequest(origin, grant, "GET", path, cursor, undefined, role), signal, project, dispatch);
}

async function readAdmittedOwner<T>({ url, token, maxBytes }: ReturnType<typeof admitRequest>, signal: AbortSignal,
  project: (value: unknown) => T, dispatch?: () => void): Promise<T> {
  return exchangeOwner(url, token, "GET", signal, maxBytes, readStatuses, (status, value) => {
    if (status === 200) return project(value);

    // Only an exact owner envelope matching its HTTP status establishes
    // invalid input or revoked access, within the original lifetime.
    const code = commonOwnerRejectionCode(status);
    if (code !== undefined && captureJsonRecord(value, ["error"])?.error === code) {
      throw new WltReadError(status);
    }
    throw new WltReadError(502);
  }, undefined, dispatch);
}

// Only generated authenticated development agreement commands are admitted.
// The command owner settles exact receipts and denials before the exchange
// retires. No command is retried by transport; no activation is implied.
export async function requestIsolatedAgreementCommand<T>(origin: string, bearer: string, path: string,
  body: string, signal: AbortSignal, settle: (status: number, value: unknown) => T,
  browserRole?: "captain" | "merchant" | "operator", dispatch?: () => void): Promise<T> {
  const { url, token, maxBytes } = admitRequest(origin, bearer, "POST", path, undefined, body, browserRole);
  return exchangeOwner(url, token, "POST", signal, maxBytes, commandStatuses, settle, body, dispatch);
}

async function exchangeOwner<T>(url: URL, bearer: string, method: "GET" | "POST", signal: AbortSignal,
  maxBytes: number, statuses: readonly number[], settle: (status: number, value: unknown) => T,
  body?: string, dispatch?: () => void): Promise<T> {
  if (signal.aborted) throw new WltReadError(503);
  const clock = createHttpDeadline(financialExchangeBudgetMs);
  const controller = new AbortController();
  let rejectStop!: (error: WltReadError) => void;
  const stopped = new Promise<never>((_resolve, reject) => { rejectStop = reject; });
  const stop = () => {
    if (controller.signal.aborted) return;
    controller.abort();
    rejectStop(new WltReadError(503));
  };
  const current = () => !signal.aborted && !controller.signal.aborted && clock.remaining() > 0;
  const assertCurrent = () => {
    if (!current()) throw new WltReadError(503);
  };
  const lifetime: ExchangeLifetime = { signal: controller.signal, deadline: clock, assertCurrent };
  signal.addEventListener("abort", stop, { once: true });
  const deadline = setTimeout(stop, financialExchangeBudgetMs);

  let dispatched = false;
  const unavailableError = () =>
    new WltReadError(503, method === "POST" ? (dispatched ? "UNCONFIRMED" : "NOT_SENT") : undefined);
  let outcome: { ok: true; value: T } | { ok: false; error: unknown };
  try {
    let response: Response;
    try {
      response = await Promise.race([Promise.resolve().then(async () => {
        assertCurrent();
        dispatch?.();
        assertCurrent();
        dispatched = true;
        const reply = await fetch(url, {
          method, signal: lifetime.signal, redirect: "error", credentials: "omit", cache: "no-store",
          headers: { Accept: "application/json", Authorization: "Bearer " + bearer,
            ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
          ...(body === undefined ? {} : { body }),
        });
        if (!current()) {
          discardResponse(reply);
          throw unavailableError();
        }
        return reply;
      }), stopped]);
    } catch {
      throw unavailableError();
    }
    const admitted = await consumeResponse(response, maxBytes, lifetime, statuses);
    assertCurrent();
    // Domain projection and rejection classification belong to this exchange.
    outcome = { ok: true, value: settle(admitted.status, admitted.value) };
  } catch (error) {
    outcome = { ok: false, error };
  } finally {
    clearTimeout(deadline);
    signal.removeEventListener("abort", stop);
  }
  // The final sample governs both a receipt and a rejection. A queued
  // timer cannot establish freshness, nor may cleanup extend the deadline.
  if (!current()) {
    if (!controller.signal.aborted) controller.abort();
    throw unavailableError();
  }
  if (!outcome.ok) {
    if (method === "POST" && outcome.error instanceof WltReadError && outcome.error.outcome === undefined) {
      throw unavailableError();
    }
    throw outcome.error;
  }
  return outcome.value;
}
