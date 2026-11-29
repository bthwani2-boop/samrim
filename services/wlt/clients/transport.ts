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

// Cleanup must not replace the admitted error or delay cancellation.
async function cancelStream(acquire: () => { cancel(): Promise<void> } | null): Promise<void> {
  try {
    await acquire()?.cancel();
  } catch {
    // A noncooperative transport is already rejected.
  }
}

function discardResponse(response: Response): void {
  void cancelStream(() => {
    const body = response.body;
    return body && !body.locked ? body : null;
  });
}

function admitFrame(response: Response, limit: number, statuses: readonly number[]): Frame {
  const status = response.status;
  if (!statuses.includes(status) ||
    response.headers.get("Cache-Control")?.toLowerCase() !== "no-store" ||
    response.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    throw new WltReadError(503);
  }
  const headers = response.headers;
  const length = headers.get("Content-Length");
  const transfer = headers.get("Transfer-Encoding");
  const encoding = headers.get("Content-Encoding");
  if ((encoding !== null && encoding.toLowerCase() !== "identity") ||
    (transfer !== null && (length !== null || transfer.toLowerCase() !== "chunked"))) {
    throw new WltReadError(502);
  }
  const declared = length === null ? null : Number(length);
  if (length !== null && (!/^[0-9]+$/.test(length) || declared === null ||
    !Number.isSafeInteger(declared) || declared <= 0 || declared > limit)) {
    throw new WltReadError(502);
  }
  return { limit, declared };
}

function checkSize(size: number, frame: Frame): void {
  if (size > frame.limit || (frame.declared !== null && size !== frame.declared)) {
    throw new WltReadError(502);
  }
}

// WLT's numeric JSON fields are bounded integers; monetary values are decimal
// strings. A safe rounded Number alone cannot prove the wire value was integral.
function exactWireInteger(lexeme: string): boolean {
  if (!Number.isSafeInteger(Number(lexeme))) return false;
  const [coefficient = "", exponent = "0"] = lexeme.split(/[eE]/);
  const [whole = "", fraction = ""] = coefficient.split(".");
  const digits = whole.replace(/^-/, "") + fraction;
  if (!/[1-9]/.test(digits)) return true;
  const scale = Number(exponent) - fraction.length;
  // A negative decimal shift is integral only when all discarded digits are
  // zero. Bound the slice by the existing digits, even for enormous exponents.
  return scale >= 0 || (-scale < digits.length && !/[1-9]/.test(digits.slice(scale)));
}

// Use the native parser for syntax and values; inspect the same bounded wire
// document for information it loses: duplicate names and exact integer values.
// Strings are indivisible tokens; the stack scopes member names to each object.
function admitDocument(text: string): unknown {
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new WltReadError(502);
  const stack: (Set<string> | null)[] = [];
  const tokens = /"(?:[^"\\]|\\[\s\S])*"|[{}\[\]]|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/g;
  for (const token of text.matchAll(tokens)) {
    const lexeme = token[0];
    switch (lexeme) {
      case "{":
        stack.push(new Set<string>());
        break;
      case "[":
        stack.push(null);
        break;
      case "}":
      case "]":
        stack.pop();
        break;
      default: {
        if (lexeme[0] !== '"') {
          if (!exactWireInteger(lexeme)) throw new WltReadError(502);
          break;
        }
        // Native syntax validation establishes that a string followed by a
        // colon is a member name. Decode it with the same native parser.
        let after = token.index + lexeme.length;
        while (after < text.length && /[ \t\r\n]/.test(text.charAt(after))) after++;
        if (text.charAt(after) !== ":") break;
        const names = stack.at(-1);
        const name: string = JSON.parse(lexeme);
        if (!names || names.has(name)) throw new WltReadError(502);
        names.add(name);
      }
    }
  }
  return parsed;
}

async function collectText(response: Response, frame: Frame, stopped: Promise<never>): Promise<string> {
  // The existing Native bridge may buffer before returning text. Verify the
  // decoded UTF-8 representation; do not claim pre-allocation byte admission.
  const text = await Promise.race([response.text(), stopped]);
  if (typeof text !== "string") throw new WltReadError(502);
  let size = 0;
  const ceiling = frame.declared ?? frame.limit;
  for (const rune of text) {
    const cp = rune.codePointAt(0);
    if (cp === undefined || (cp >= 0xd800 && cp <= 0xdfff)) throw new WltReadError(502);
    size += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
    if (size > ceiling) throw new WltReadError(502);
  }
  checkSize(size, frame);
  return text;
}

async function collectStream(reader: ReadableStreamDefaultReader<Uint8Array>, frame: Frame,
  stopped: Promise<never>): Promise<string> {
  let complete = false;
  try {
    const text = await Promise.race([(async () => {
      const bytes = new Uint8Array(frame.declared ?? frame.limit);
      let size = 0;
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        if (!(chunk.value instanceof Uint8Array) || chunk.value.byteLength > bytes.length - size) {
          throw new WltReadError(502);
        }
        bytes.set(chunk.value, size);
        size += chunk.value.byteLength;
      }
      checkSize(size, frame);
      // Preserve a wire BOM so native JSON syntax validation rejects it, as
      // it does for the text bridge. Do not silently normalize either input.
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, size));
    })(), stopped]);
    complete = true;
    return text;
  } finally {
    if (!complete) void cancelStream(() => reader);
    reader.releaseLock();
  }
}

// Before a reader is acquired the response owns cleanup. Once acquired,
// only that reader owns collection, cancellation and release. Both paths
// converge on the same complete document admission before financial parsing.
async function consumeResponse(response: Response, limit: number, signal: AbortSignal,
  stopped: Promise<never>, statuses: readonly number[]): Promise<unknown> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    if (signal.aborted) throw new WltReadError(503);
    const frame = admitFrame(response, limit, statuses);
    const body = response.body;
    let text: string;
    if (body?.getReader && typeof TextDecoder === "function") {
      reader = body.getReader();
      text = await collectStream(reader, frame, stopped);
    } else {
      text = await collectText(response, frame, stopped);
    }
    if (signal.aborted) throw new WltReadError(503);
    return admitDocument(text);
  } catch (error) {
    if (!reader) discardResponse(response);
    if (signal.aborted) throw new WltReadError(503);
    throw error instanceof WltReadError ? error : new WltReadError(502);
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

  const controller = new AbortController();
  let rejectStop!: (error: WltReadError) => void;
  const stopped = new Promise<never>((_resolve, reject) => { rejectStop = reject; });
  const stop = () => {
    controller.abort();
    rejectStop(new WltReadError(503));
  };
  signal.addEventListener("abort", stop, { once: true });
  const deadline = setTimeout(stop, readBudgetMs);

  try {
    let response: Response;
    try {
      response = await Promise.race([Promise.resolve().then(async () => {
        if (controller.signal.aborted) throw new WltReadError(503);
        const reply = await fetch(url, {
          method, signal: controller.signal, redirect: "error", credentials: "omit", cache: "no-store",
          headers: { Accept: "application/json", Authorization: "Bearer " + bearer,
            ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
          ...(body === undefined ? {} : { body }),
        });
        if (controller.signal.aborted) {
          discardResponse(reply);
          throw new WltReadError(503);
        }
        return reply;
      }), stopped]);
    } catch {
      throw new WltReadError(503);
    }
    const value = await consumeResponse(response, maxBytes, controller.signal, stopped, statuses);
    if (controller.signal.aborted) throw new WltReadError(503);
    return { status: response.status, value };
  } finally {
    clearTimeout(deadline);
    signal.removeEventListener("abort", stop);
  }
}
