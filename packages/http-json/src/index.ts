/** Admit an exact serialized HTTP(S) origin with an explicit port.
 * Default-port spelling is excluded unless the consuming contract explicitly
 * admits it; URL.port is empty for that case. Host and trust remain owner policy.
 * Never coerce input or repair an alias. */
export function parseExplicitHttpOrigin(raw: unknown, allowHttps = false, allowDefaultPort = false): URL | null {
  if (typeof raw !== "string") return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && !(allowHttps === true && url.protocol === "https:")) return null;
    if (raw === url.origin && Number(url.port) > 0) return url;
    if (allowDefaultPort === true && url.port === "" &&
        raw === url.origin + (url.protocol === "http:" ? ":80" : ":443")) return url;
    return null;
  } catch { return null; }
}

/** Domain-neutral bounded HTTP representation admission. */
type Message = Pick<Request, "headers" | "body"> & Partial<Pick<Request, "bodyUsed">>;
export type BodyOptions = Readonly<{
  mode: "json" | "empty";
  maxBytes: number;
  timeoutMs: number;
  signal?: AbortSignal | null;
  deadline?: HttpDeadline;
  allowEncoded?: boolean;
  boundEncoded?: boolean;
  canonicalEmptyLength?: boolean;
  allowEmptyChunks?: boolean;
  discardUnacquired?: boolean;
  admitHeaders?: (headers: Headers) => void | Promise<void>;
}>;
/** An exchange and its bounded phases share one nondecreasing clock.
 * A corrupt sample retires the entire clock; a phase may only narrow its
 * parent's original cutoff. Native timers wake stalled IO, never admit data. */
export type HttpDeadline = Readonly<{
  valid: boolean;
  remaining(): number;
  narrow(timeoutMs: number): HttpDeadline;
}>;

/** One native monotonic observation. An unavailable, regressed or
 * unrepresentable sample retires the source for every dependent phase.
 * Recovery requires an explicitly new observation, never a repaired clock. */
export function createMonotonicClock(): () => number | null {
  let latest = 0;
  let retired = false;
  return () => {
    if (!retired) {
      try {
        const now = performance.now();
        if (Number.isFinite(now) && now >= latest && now <= Number.MAX_SAFE_INTEGER) {
          latest = now;
          return now;
        }
      } catch { /* Unavailable native time cannot authorize an outcome. */ }
      retired = true;
    }
    return null;
  };
}

export function createHttpDeadline(timeoutMs: number, expiresAt?: number): HttpDeadline {
  const sample = createMonotonicClock();

  function window(start: number | null, budget: number, upper: number, parentValid: boolean): HttpDeadline {
    const cutoff = start === null ? Number.NaN : Math.min(start + budget, upper);
    const valid = parentValid && start !== null && Number.isSafeInteger(budget) &&
      budget > 0 && budget <= 2147483647 && Number.isFinite(cutoff) && cutoff <= Number.MAX_SAFE_INTEGER;
    let retired = !valid;
    return Object.freeze({
      valid,
      remaining() {
        if (retired) return 0;
        const now = sample();
        if (now === null || now >= cutoff) {
          retired = true;
          return 0;
        }
        return cutoff - now;
      },
      narrow(childBudget: number) {
        return window(retired ? null : sample(), childBudget, cutoff, valid);
      },
    });
  }

  return window(sample(), timeoutMs, expiresAt ?? Infinity,
    expiresAt === undefined || Number.isFinite(expiresAt));
}

type Frame = { ceiling: number; expected: number | null };
export class HttpBodyError extends Error {
  constructor(readonly kind: "media" | "bounds" | "length" | "framing" | "stream" | "deadline" | "cancelled" | "text", message: string, readonly jsonMedia = false) {
    super(message);
    this.name = "HttpBodyError";
  }
}
async function discard(acquire: () => { cancel(): Promise<void> } | null): Promise<void> {
  try { await acquire()?.cancel(); } catch { /* Cleanup cannot change the established outcome. */ }
}
export function discardResponse(response: Pick<Response, "body"> & Partial<Pick<Response, "bodyUsed">>): void {
  void discard(() => {
    if (response.bodyUsed) return null;
    const body = response.body;
    return body && !body.locked ? body : null;
  });
}
function jsonMedia(media: string | null): boolean {
  return media !== null && /^application\/json(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:utf-8|"utf-8"))?$/i.test(media);
}
function admitFrame(headers: Headers, options: BodyOptions, assertCurrent: () => void): Frame | Promise<Frame> {
  const { maxBytes, mode } = options;
  if (mode !== "json" && mode !== "empty") throw new HttpBodyError("media", "Unsupported body representation");
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || (mode !== "empty" && maxBytes === 0)) {
    throw new HttpBodyError("bounds", "Invalid body bounds");
  }
  const finish = (): Frame => {
    assertCurrent();
    if (mode === "json") {
      const media = headers.get("Content-Type");
      if (!jsonMedia(media)) throw new HttpBodyError("media", "Invalid JSON media", media?.split(";")[0]?.trim().toLowerCase() === "application/json");
    }
    const length = headers.get("Content-Length");
    const transfer = headers.get("Transfer-Encoding");
    const encoding = headers.get("Content-Encoding")?.toLowerCase() ?? "identity";
    if (transfer !== null && (length !== null || transfer.toLowerCase() !== "chunked")) throw new HttpBodyError("framing", "Invalid body framing");
    const declared = length === null ? null : Number(length);
    if (declared !== null && (!/^\d+$/.test(length ?? "") || !Number.isSafeInteger(declared))) throw new HttpBodyError("length", "invalid body length");
    if (mode === "empty") {
      if (maxBytes !== 0 || transfer !== null || encoding !== "identity" || (declared !== null && declared !== 0) ||
          (options.canonicalEmptyLength && length !== null && length !== "0")) throw new HttpBodyError("framing", "Invalid empty body framing");
      return { ceiling: 0, expected: 0 };
    }
    if (declared === 0) throw new HttpBodyError("length", "invalid body length");
    if (encoding === "identity") {
      if (declared !== null && declared > maxBytes) throw new HttpBodyError("bounds", "Oversized body");
      return { ceiling: declared ?? maxBytes, expected: declared };
    }
    // Fetch exposes decoded bytes; wire Content-Length is not the decoded size.
    if (!options.allowEncoded || !["gzip", "deflate", "br", "zstd"].includes(encoding)) throw new HttpBodyError("framing", "Invalid body encoding");
    if (options.boundEncoded && declared !== null && declared > maxBytes) throw new HttpBodyError("bounds", "Oversized encoded body");
    return { ceiling: maxBytes, expected: null };
  };
  const admission = options.admitHeaders?.(headers);
  return admission === undefined ? finish() : Promise.resolve(admission).then(finish);
}

type NumberProfile = "integer" | "decimal" | "finite";
type NumberPolicy = NumberProfile | ((member: string | undefined, parent: string | undefined) => NumberProfile);

function admitNumberProfile(value: unknown): NumberProfile {
  if (value === "integer" || value === "decimal" || value === "finite") return value;
  throw new Error("Invalid JSON number policy");
}

/** Preserve integral wire meaning before binary64 rounding can disguise a
 * fraction or underflow as a valid revision, count or quantity. Non-integral
 * finite values remain binary64 decimals; the domain owner checks their range. */
function admitsWireNumber(lexeme: string, numbers: NumberProfile): boolean {
  const value = Number(lexeme);
  if (!Number.isFinite(value)) return false;
  if (numbers === "finite") return true;
  if (!Number.isInteger(value)) return numbers === "decimal";
  if (!Number.isSafeInteger(value)) return false;

  const [coefficient = "", exponent = "0"] = lexeme.split(/[eE]/);
  const [whole = "", fraction = ""] = coefficient.split(".");
  const digits = whole.replace(/^-/, "") + fraction;
  if (!/[1-9]/.test(digits)) return true;

  // A nonzero integer in decimal has no nonzero digit below its units place.
  // Work on the bounded original spelling, not a huge exponent expansion.
  const scale = Number(exponent) - fraction.length;
  return scale >= 0 || (-scale < digits.length && !/[1-9]/.test(digits.slice(scale)));
}

/** Admit the original JSON text after its transport has bounded and decoded it. */
export function parseJSONDocument(text: string, numbers: NumberPolicy = "decimal"): unknown {
  // The wire profile is narrower than ECMAScript JSON.parse, which coerces
  // arbitrary input to a string. Admit original text and the closed numeric
  // policy before native parsing; a resolver must return a valid profile
  // for every numeric token. Never inspect a different coerced document.
  if (typeof text !== "string") throw new Error("Invalid JSON text");
  const policy = typeof numbers === "function" ? numbers : admitNumberProfile(numbers);
  // Native JSON alone owns grammar. Inspect its already validated text in a
  // forward-only pass: no backtracking expression, recursive grammar parser
  // or reserialization that could lose original names and number spellings.
  const value: unknown = JSON.parse(text);
  type ObjectFrame = { names: Set<string>; member?: string; parent: string | undefined };
  const objects: (ObjectFrame | null)[] = [];
  let index = 0;
  while (index < text.length) {
    const start = index++;
    const character = text.charAt(start);
    const frame = objects.at(-1);
    switch (character) {
      case "{": objects.push({ names: new Set<string>(), parent: frame?.member }); continue;
      case "[": objects.push(null); continue;
      case "}":
      case "]": objects.pop(); continue;
      case '"': {
        // Grammar has already proved a closing quote and legal escapes.
        // Consume each escaped character exactly once, including backslashes.
        while (index < text.length) {
          const unit = text.charAt(index++);
          if (unit === "\\") index++;
          else if (unit === '"') break;
        }
        const decoded = JSON.parse(text.slice(start, index)) as string;
        // UTF-8 decoding alone cannot reject lone surrogates introduced by JSON
        // escapes. In Unicode mode a valid surrogate pair is one code point.
        if (/[\uD800-\uDFFF]/u.test(decoded)) throw new Error("Invalid JSON Unicode string");
        while (index < text.length && " \t\r\n".includes(text.charAt(index))) index++;
        if (text.charAt(index) !== ":") continue;
        if (!frame || frame.names.has(decoded)) throw new Error("Ambiguous JSON member");
        frame.names.add(decoded);
        frame.member = decoded;
        continue;
      }
    }
    // Only validated number tokens begin with a digit or minus sign. The
    // remaining numeric characters cannot occur in a neighbouring JSON token.
    if (character === "-" || "0123456789".includes(character)) {
      while (index < text.length && "0123456789.eE+-".includes(text.charAt(index))) index++;
      const profile = typeof policy === "function" ? admitNumberProfile(policy(frame?.member, frame?.parent)) : policy;
      if (!admitsWireNumber(text.slice(start, index), profile)) throw new Error("Invalid JSON wire number");
    }
  }
  return value;
}

/** Strict original UTF-8 bytes; reject BOM rather than normalize wire text. */
export function decodeHTTPText(bytes: Uint8Array, maxTextLength?: number): string {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) throw new HttpBodyError("text", "Invalid body BOM");
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  if (!decoder.fatal) throw new HttpBodyError("text", "Strict UTF-8 decoder unavailable");
  const text = decoder.decode(bytes);
  if (maxTextLength !== undefined && (!Number.isSafeInteger(maxTextLength) || maxTextLength <= 0 || text.length > maxTextLength)) throw new HttpBodyError("bounds", "Oversized text");
  return text;
}

/** The single framing, byte-stream ownership and deadline engine. Header
 * admission and projection, including asynchronous results, share the
 * original lifetime. A null body is an empty byte sequence, not a second
 * acceptance path. Callbacks must not perform external mutations. */
export async function readBoundedBody<T>(message: Message, options: BodyOptions, project: (bytes: Uint8Array) => T | Promise<T>): Promise<T> {
  const { timeoutMs, deadline, signal } = options;
  const lifetime = deadline ? deadline.narrow(timeoutMs) : createHttpDeadline(timeoutMs);
  let body: ReadableStream<Uint8Array> | null = null;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let interrupt: (() => void) | undefined;
  let ended = false;
  let finished = false;

  const assertLifetime = () => {
    if (signal?.aborted) throw new HttpBodyError("cancelled", "Body read cancelled");
    const remaining = lifetime.remaining();
    if (remaining <= 0) throw new HttpBodyError("deadline", "Body read deadline exceeded");
    return remaining;
  };
  const assertCurrent = () => {
    if (finished) throw new HttpBodyError("deadline", "Body read deadline exceeded");
    return assertLifetime();
  };

  let outcome: { ok: true; value: T } | { ok: false; error: unknown };
  try {
    // Retain the original body for cleanup, but admit its lifetime before
    // reading metadata, acquiring a reader or projecting even an empty body.
    body = message.body;
    if (signal?.aborted) throw new HttpBodyError("cancelled", "Body read cancelled");
    if (!lifetime.valid) throw new HttpBodyError("bounds", "Invalid body deadline");

    // Fetch body ownership requires both an undisturbed stream and an
    // unlocked reader. Recheck after owner metadata admission.
    const assertUnread = () => {
      const unavailable = message.bodyUsed || body?.locked;
      assertCurrent();
      if (unavailable) throw new HttpBodyError("stream", "Body stream unavailable");
    };
    assertUnread();
    const remaining = assertCurrent();
    const stopped = new Promise<never>((_, reject) => {
      interrupt = () => reject(new HttpBodyError("cancelled", "Body read cancelled"));
      signal?.addEventListener("abort", interrupt, { once: true });
      timer = setTimeout(() => reject(new HttpBodyError("deadline", "Body read deadline exceeded")), Math.ceil(remaining));
    });

    const value = await Promise.race([stopped, (async () => {
      assertCurrent();
      const admission = admitFrame(message.headers, options, assertCurrent);
      const frame = admission instanceof Promise ? await admission : admission;
      assertUnread();
      let bytes: Uint8Array;
      if (body === null && options.mode === "empty") {
        bytes = new Uint8Array(0);
      } else {
        if (!body?.getReader) throw new HttpBodyError("stream", "Body stream unavailable");
        const acquired = body.getReader();
        reader = acquired;
        assertCurrent();
        const buffer = new Uint8Array(frame.ceiling);
        let used = 0;
        for (;;) {
          assertCurrent();
          const chunk = await acquired.read();
          if (chunk.done) ended = true;
          assertCurrent();
          if (chunk.done) {
            if (frame.expected !== null && frame.expected !== used) throw new HttpBodyError("length", "Body length mismatch");
            bytes = buffer.subarray(0, used);
            break;
          }
          if (!(chunk.value instanceof Uint8Array) || (options.mode === "empty" && !options.allowEmptyChunks)) throw new HttpBodyError("stream", "Invalid body chunk");
          if (chunk.value.byteLength > buffer.length - used) throw new HttpBodyError(frame.expected === null ? "bounds" : "length", frame.expected === null ? "Oversized body" : "Body length mismatch");
          buffer.set(chunk.value, used);
          used += chunk.value.byteLength;
        }
      }
      assertCurrent();
      return project(bytes);
    })()]);
    assertCurrent();
    outcome = { ok: true, value };
  } catch (error) {
    outcome = { ok: false, error };
  } finally {
    // Retire the losing operation before releasing any owned resources.
    // A late metadata or projection result cannot acquire a reader or admit data.
    finished = true;
    if (timer !== undefined) clearTimeout(timer);
    if (interrupt) signal?.removeEventListener("abort", interrupt);
    if (reader) {
      const acquired = reader;
      if (!ended) void discard(() => acquired);
      try { acquired.releaseLock(); } catch { /* Cleanup cannot replace the original read error. */ }
    } else if (options.discardUnacquired !== false) {
      void discard(() => !message.bodyUsed && body && !body.locked ? body : null);
    }
  }
  // Both a projection and a policy refusal require the same final lifetime
  // observation after cleanup. Invalid initial bounds retain their original
  // admission error; a valid window can never publish a stale outcome.
  if (lifetime.valid) assertLifetime();
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}

/** Capture plain JSON data fields once, without invoking accessors or
 * iterators. Domain-specific keys, values and error outcomes remain with their owner. */
export function captureJsonRecord(value: unknown, required?: readonly string[], optional: readonly string[] = []): Record<string, unknown> | undefined {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== null && prototype !== Object.prototype) return undefined;
    const fields = Object.getOwnPropertyDescriptors(value) as Record<string, PropertyDescriptor>;
    const record: Record<string, unknown> = Object.create(null);
    for (const key of Reflect.ownKeys(fields)) {
      if (typeof key !== "string" || (required !== undefined && !required.includes(key) && !optional.includes(key))) return undefined;
      const field = fields[key];
      if (!field?.enumerable || !Object.hasOwn(field, "value")) return undefined;
      record[key] = field.value;
    }
    if (required !== undefined && !required.every(key => Object.hasOwn(record, key))) return undefined;
    return record;
  } catch { return undefined; }
}

export function captureJsonArray(value: unknown, limit: number, minimum = 0): unknown[] | undefined {
  try {
    if (!Number.isSafeInteger(limit) || !Number.isSafeInteger(minimum) || minimum < 0 || minimum > limit ||
        !Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return undefined;
    const length = Object.getOwnPropertyDescriptor(value, "length")?.value;
    if (!Number.isSafeInteger(length) || length < minimum || length > limit) return undefined;
    const fields = Object.getOwnPropertyDescriptors(value) as Record<string, PropertyDescriptor>;
    if (!Object.hasOwn(fields, "length") || fields.length?.value !== length || Reflect.ownKeys(fields).length !== length + 1) return undefined;
    const items: unknown[] = [];
    for (let index = 0; index < length; index++) {
      const field = fields[String(index)];
      if (!Object.hasOwn(fields, String(index)) || !field?.enumerable || !Object.hasOwn(field, "value")) return undefined;
      items.push(field.value);
    }
    return items;
  } catch { return undefined; }
}

export function exactJsonKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}
