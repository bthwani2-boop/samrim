import { admitsJSONMediaType, parseJSONDocument } from "@bthwani/http-json";
import { WltReadError } from "./errors.ts";
import { wltOperations } from "./generated/wlt-operations.ts";
import { exactRecord, fundingIdValid } from "./validation.ts";

const readBudgetMs = 12_000;
type Frame = { limit: number; declared: number | null };

type OwnerMode = "read" | "command";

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

// The shared connection admission is evaluated on primitive values only.
// Construct the URL once from the admitted origin; no caller-supplied object
// can be coerced again after validation or while serializing Authorization.
export function admitOwnerConnection(origin: unknown, bearer: unknown, mode: OwnerMode) {
  const address = typeof origin === "string" &&
    /^http:\/\/(127\.0\.0\.1|10\.0\.2\.2):([1-9][0-9]{0,4})$/.exec(origin);
  if (typeof origin !== "string" || !address || address[0] !== origin ||
    Number(address[2]) > 65535 || (mode === "command" && address[1] !== "127.0.0.1")) {
    throw new WltReadError(503);
  }
  if (typeof bearer !== "string" || bearer.length !== 43 ||
    !/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(bearer)) throw new WltReadError(401);
  return { root: new URL(origin), token: bearer };
}

function admitRequest(origin: unknown, bearer: unknown, method: "GET" | "POST", path: unknown,
  cursor?: string, body?: string) {
  if (typeof path !== "string" || (method !== "GET" && method !== "POST")) throw new WltReadError(503);
  const { root, token } = admitOwnerConnection(origin, bearer, method === "POST" ? "command" : "read");
  const parts = path.split("/");
  const history = path === wltOperations.listCurrentCustomerWalletTransactions.path;
  const checkout = parts.at(-1);
  const readStore = parts.at(-2);
  const commandStore = parts[4];
  const storeId = (value: unknown): value is string =>
    typeof value === "string" && /^[a-z0-9-]{1,64}$/.test(value);
  if (method === "GET") {
    const allocation = fundingIdValid(checkout) &&
      path === wltOperations.getCurrentCustomerOrderPaymentAllocation.path.replace("{checkoutID}", checkout);
    const agreement = storeId(readStore) &&
      (path === wltOperations.getOperatorCommercialAgreementReview.path.replace("{storeID}", readStore) ||
       path === wltOperations.getOwnedMerchantCommercialAgreementReview.path.replace("{storeID}", readStore));
    if (!history && path !== wltOperations.getCurrentCustomerWalletBalance.path && !allocation && !agreement) {
      throw new WltReadError(503);
    }
  } else {
    if (!storeId(commandStore) ||
      (path !== wltOperations.recordIsolatedMerchantAgreementDecision.path.replace("{storeID}", commandStore) &&
       path !== wltOperations.recordIsolatedFinanceAgreementDecision.path.replace("{storeID}", commandStore) &&
       path !== wltOperations.recordIsolatedFinanceAgreementProposal.path.replace("{storeID}", commandStore))) {
      throw new WltReadError(503);
    }
    if (typeof body !== "string" || body.length === 0) throw new WltReadError(400);
  }
  const url = new URL(path, root);
  if (url.origin !== root.origin) throw new WltReadError(503);
  if (cursor !== undefined) {
    if (method !== "GET" || !history || typeof cursor !== "string" || !/^[A-Za-z0-9_-]{20,240}$/.test(cursor)) {
      throw new WltReadError(400);
    }
    url.searchParams.set("cursor", cursor);
  }
  return { url, token, maxBytes: method === "GET" && history ? 8192 : 4096 };
}

// Finalization is best effort: neither cancellation nor lock release may
// replace the established transport outcome or extend the read deadline.
function cancelStream(stream: { cancel(): Promise<void> }): void {
  try {
    // Normalize adapter settlement at the native Promise boundary. Neither a
    // synchronous exception nor a rejected thenable may escape finalization.
    void Promise.resolve(stream.cancel()).catch(() => {});
  } catch {
    // A noncooperative adapter cannot delay or replace the caller's result.
  }
}

function discardResponse(response: Response): void {
  try {
    const body = response.body;
    if (body && !body.locked) cancelStream(body);
  } catch {
    // The response has not been admitted.
  }
}

function finalizeReader(reader: ReadableStreamDefaultReader<Uint8Array>, complete: boolean): void {
  if (!complete) cancelStream(reader);
  try {
    reader.releaseLock();
  } catch {
    // A faulty adapter cannot change already established owner evidence.
  }
}

function admitFrame(response: Response, limit: number, statuses: readonly number[]): Frame {
  const headers = response.headers;
  if (!statuses.includes(response.status) || headers.get("Cache-Control")?.toLowerCase() !== "no-store") {
    throw new WltReadError(503);
  }
  // The shared predicate decides admission from its first observed media
  // value. Further reads only classify an already rejected response.
  if (!admitsJSONMediaType(headers)) {
    const media = headers.get("Content-Type");
    throw new WltReadError(media?.split(";")[0]?.trim().toLowerCase() === "application/json" ? 502 : 503);
  }
  const length = headers.get("Content-Length");
  const transfer = headers.get("Transfer-Encoding");
  const encoding = headers.get("Content-Encoding");
  if ((encoding !== null && encoding.toLowerCase() !== "identity") ||
    (transfer !== null && (length !== null || transfer.toLowerCase() !== "chunked"))) {
    throw new WltReadError(502);
  }
  const declared = length === null ? null : Number(length);
  if (declared !== null && (!/^[0-9]+$/.test(length ?? "") ||
    !Number.isSafeInteger(declared) || declared <= 0 || declared > limit)) {
    throw new WltReadError(502);
  }
  return { limit: declared ?? limit, declared };
}

// The shared parser owns wire syntax, Unicode and exact integer admission.
// WLT additionally requires an object; whole-YER amounts remain strings.
function admitDocument(text: string): unknown {
  const document = parseJSONDocument(text, "integer");
  if (!document || typeof document !== "object" || Array.isArray(document)) {
    throw new WltReadError(502);
  }
  return document;
}

function decodeFinancialBytes(bytes: Uint8Array): string {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) throw new WltReadError(502);
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  if (!decoder.fatal) throw new WltReadError(502);
  return decoder.decode(bytes);
}

// The one request lifetime includes dispatch, metadata, reader acquisition,
// every read and decoding. A queued timer alone cannot establish freshness.
type ExchangeLifetime = {
  signal: AbortSignal;
  stopped: Promise<never>;
  assertCurrent: () => void;
};

// A single byte-stream path for Web, Node and admitted Expo Native Fetch.
async function consumeResponse(response: Response, limit: number, lifetime: ExchangeLifetime,
  statuses: readonly number[]): Promise<unknown> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let complete = false;
  try {
    lifetime.assertCurrent();
    const frame = admitFrame(response, limit, statuses);
    lifetime.assertCurrent();
    const body = response.body;
    if (!body?.getReader || typeof TextDecoder !== "function") throw new WltReadError(502);
    lifetime.assertCurrent();
    reader = body.getReader();
    const source = reader;
    const bytes = await Promise.race([(async () => {
      const buffer = new Uint8Array(frame.limit);
      let size = 0;
      for (;;) {
        lifetime.assertCurrent();
        const chunk = await source.read();
        if (chunk.done) complete = true;
        lifetime.assertCurrent();
        if (chunk.done) break;
        if (!(chunk.value instanceof Uint8Array) || chunk.value.byteLength > buffer.length - size) {
          throw new WltReadError(502);
        }
        buffer.set(chunk.value, size);
        size += chunk.value.byteLength;
      }
      if (frame.declared !== null && size !== frame.declared) throw new WltReadError(502);
      return buffer.subarray(0, size);
    })(), lifetime.stopped]);
    lifetime.assertCurrent();
    const document = admitDocument(decodeFinancialBytes(bytes));
    lifetime.assertCurrent();
    return document;
  } catch (error) {
    if (!reader) discardResponse(response);
    lifetime.assertCurrent();
    throw error instanceof WltReadError ? error : new WltReadError(502);
  } finally {
    if (reader) finalizeReader(reader, complete);
  }
}

export async function readOwner(origin: string, bearer: string, method: "GET", path: string,
  signal: AbortSignal, cursor?: string): Promise<unknown> {
  if (method !== "GET") throw new WltReadError(503);
  const { url, token, maxBytes } = admitRequest(origin, bearer, "GET", path, cursor);
  const { status, value } = await exchangeOwner(url, token, method, signal, maxBytes, readStatuses);
  if (status === 200) return value;

  // All responses, including denials, pass the same bounded private JSON
  // admission. Only an exact owner envelope matching its HTTP status can
  // establish invalid input or revoked access; other replies stay unavailable.
  const code = commonOwnerRejectionCode(status);
  if (code !== undefined && exactRecord(value, ["error"]).error === code) {
    throw new WltReadError(status);
  }
  throw new WltReadError(502);
}

// Only generated disposable integration commands are admitted here. The
// serving reader remains GET-only; no command is retried by the transport.
export async function requestIsolatedAgreementCommand(origin: string, bearer: string, path: string,
  body: string, signal: AbortSignal): Promise<{ status: number; value: unknown }> {
  const { url, token, maxBytes } = admitRequest(origin, bearer, "POST", path, undefined, body);
  return exchangeOwner(url, token, "POST", signal, maxBytes, commandStatuses, body);
}

async function exchangeOwner(url: URL, bearer: string, method: "GET" | "POST", signal: AbortSignal,
  maxBytes: number, statuses: readonly number[], body?: string): Promise<{ status: number; value: unknown }> {
  if (signal.aborted) throw new WltReadError(503);
  const expires = performance.now() + readBudgetMs;
  const controller = new AbortController();
  let rejectStop!: (error: WltReadError) => void;
  const stopped = new Promise<never>((_resolve, reject) => { rejectStop = reject; });
  const stop = () => {
    if (controller.signal.aborted) return;
    controller.abort();
    rejectStop(new WltReadError(503));
  };
  const current = () => !signal.aborted && !controller.signal.aborted && performance.now() < expires;
  const assertCurrent = () => {
    if (!current()) throw new WltReadError(503);
  };
  const lifetime: ExchangeLifetime = { signal: controller.signal, stopped, assertCurrent };
  signal.addEventListener("abort", stop, { once: true });
  const deadline = setTimeout(stop, readBudgetMs);

  try {
    let response: Response;
    try {
      response = await Promise.race([Promise.resolve().then(async () => {
        assertCurrent();
        const reply = await fetch(url, {
          method, signal: lifetime.signal, redirect: "error", credentials: "omit", cache: "no-store",
          headers: { Accept: "application/json", Authorization: "Bearer " + bearer,
            ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
          ...(body === undefined ? {} : { body }),
        });
        if (!current()) {
          discardResponse(reply);
          throw new WltReadError(503);
        }
        return reply;
      }), stopped]);
    } catch {
      throw new WltReadError(503);
    }
    const value = await consumeResponse(response, maxBytes, lifetime, statuses);
    const status = response.status;
    assertCurrent();
    return { status, value };
  } finally {
    clearTimeout(deadline);
    signal.removeEventListener("abort", stop);
    // Once elapsed or cancelled, stop the original native request even when
    // a ready microtask observed the deadline before the queued timer.
    if (!current() && !controller.signal.aborted) controller.abort();
  }
}
