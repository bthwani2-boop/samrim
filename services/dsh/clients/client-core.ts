/** Shared DSH SDK error, endpoint validation and bounded owner-response decoding. */
export class DshPublicError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string) {
    super(code);
    this.name = "DshPublicError";
    this.status = status;
    this.code = code;
  }
}

/** Admit a serialized HTTP(S) origin, optionally followed by one root slash.
 * URL parsing alone is insufficient: it silently removes syntax such as dot
 * segments, empty userinfo, whitespace and alternate IPv4 spellings.
 * Storefront destinations must not use the Android emulator bridge.
 */
export function configuredOrigin(value: unknown, audience: "owner" | "storefront" = "owner"): URL {
  if (value === "") throw new DshPublicError(0, "DSH_ENDPOINT_NOT_CONFIGURED");
  if (typeof value !== "string") throw new DshPublicError(0, "DSH_ENDPOINT_INVALID");
  let root: URL;
  try {
    root = new URL(value);
  } catch {
    throw new DshPublicError(0, "DSH_ENDPOINT_INVALID");
  }
  const local = root.hostname === "localhost" || root.hostname === "127.0.0.1" ||
    (audience === "owner" && root.hostname === "10.0.2.2");
  const secure = root.protocol === "https:" || (root.protocol === "http:" && local);
  if (!secure || (value !== root.origin && value !== `${root.origin}/`)) {
    throw new DshPublicError(0, "DSH_ENDPOINT_UNSAFE");
  }
  return root;
}

export function endpoint(baseUrl: string, path: string): URL {
  const root = configuredOrigin(baseUrl);
  const pathname = path.split("?")[0] ?? "";
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\") ||
    path.includes("#") || Array.from(path).some(character =>
      character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127) ||
    /(^|\/)(?:\.|%2e){1,2}(\/|$)/i.test(pathname)) {
    throw new DshPublicError(0, "DSH_ENDPOINT_UNSAFE");
  }
  const target = new URL(path, root);
  if (target.origin !== root.origin) throw new DshPublicError(0, "DSH_ENDPOINT_UNSAFE");
  return target;
}

/** Bound the UTF-8 representation without allocating an encoded copy or
 * requiring browser-only globals in native clients. Lone surrogates have
 * no valid UTF-8 representation and must not be silently replaced.
 */
export function utf8Within(value: string, maxBytes: number): boolean {
  if (value.length > maxBytes) return false;
  let bytes = 0;
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (character.length === 2) bytes += 4;
    else if (code >= 0xd800 && code <= 0xdfff) return false;
    else bytes += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : 3;
    if (bytes > maxBytes) return false;
  }
  return true;
}

/** Reference to an Identity actor, matching the existing DSH Go owner:
 * nonempty valid UTF-8, at most 128 bytes, no edge whitespace or controls.
 * An actor reference binds a response; it does not confer authorization.
 */
export function validOwnerActorId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 &&
    !/^\p{White_Space}|\p{White_Space}$/u.test(value) &&
    !/\p{Cc}/u.test(value) && utf8Within(value, 128);
}

export function onlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every(key => allowed.includes(key));
}

/** Admit Gregorian owner timestamps, preserving their original offset and
 * fractional precision. Go time.Time does not support leap-second notation.
 * Validate the local calendar before any offset conversion: Date.parse
 * alone normalizes impossible calendar dates and 24:00.
 */
export function isDateTime(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = /^(\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  const wall = match?.[1];
  if (!wall || match[0] !== value) return false;
  const instant = Date.parse(wall + "Z");
  return Number.isFinite(instant) && new Date(instant).toISOString().slice(0, 19) === wall;
}

const bodyDeadlineMs = 5_000;

// One best-effort cancellation boundary handles native synchronous access and
// asynchronous cancellation alike. Callers never wait for transport cleanup.
async function discardStream(acquire: () => { cancel(): Promise<void> } | null): Promise<void> {
  try {
    await acquire()?.cancel();
  } catch {
    // Cleanup failure must not replace the established owner outcome.
  }
}

function discardUnread(response: Response): void {
  void discardStream(() => {
    if (response.bodyUsed) return null;
    const body = response.body;
    return body && !body.locked ? body : null;
  });
}

// A response body has its own established byte and read budget. Header
// acquisition must also settle even when a native fetch ignores cancellation.
const headerDeadlineMs = 10_000;

export async function fetchOwnerHeaders(input: string | URL, init: RequestInit): Promise<Response> {
  const caller = init.signal;
  const stale = () => new DshPublicError(0, "OWNER_RESPONSE_STALE");
  if (caller?.aborted) throw stale();

  const transport = new AbortController();
  let interrupted = false;
  let rejectStopped!: (error: Error) => void;
  const stopped = new Promise<never>((_, reject) => { rejectStopped = reject; });
  function interrupt(error: Error): void {
    if (interrupted) return;
    interrupted = true;
    rejectStopped(error);
    transport.abort();
  }
  const onAbort = () => interrupt(stale());
  caller?.addEventListener("abort", onAbort, { once: true });
  const deadline = setTimeout(() => interrupt(new Error("DSH owner header deadline exceeded")), headerDeadlineMs);

  try {
    const pending = (async () => {
      const response = await fetch(input, { ...init, signal: transport.signal });
      if (interrupted) {
        discardUnread(response);
        throw stale();
      }
      return response;
    })();
    const response = await Promise.race([pending, stopped]);
    if (caller?.aborted) {
      discardUnread(response);
      throw stale();
    }
    return response;
  } finally {
    clearTimeout(deadline);
    caller?.removeEventListener("abort", onAbort);
  }
}

// The response boundary owns unread bodies. The bounded decoder owns its
// acquired reader, including cancellation before releasing the lock.
export async function consumeOwnerResponse<T>(
  response: Response, consume: () => Promise<T>,
): Promise<T> {
  try {
    return await consume();
  } finally {
    discardUnread(response);
  }
}

// Native parsing establishes grammar. Examine the original numeric tokens
// before rounded binary64 values can pass integer validation; reject duplicate
// members (including escaped aliases) before native last-member-wins semantics
// can hide them. The bounded response has only three decimal field contracts.
function exactWireInteger(lexeme: string): boolean {
  if (!Number.isSafeInteger(Number(lexeme))) return false;
  const [coefficient = "", exponent = "0"] = lexeme.split(/[eE]/);
  const [whole = "", fraction = ""] = coefficient.split(".");
  const digits = whole.replace(/^-/, "") + fraction;
  if (!/[1-9]/.test(digits)) return true;
  const scale = Number(exponent) - fraction.length;
  return scale >= 0 || (-scale < digits.length && !/[1-9]/.test(digits.slice(scale)));
}

function admitOwnerDocument(text: string): unknown {
  const document: unknown = JSON.parse(text);
  type ObjectFrame = { names: Set<string>; name?: string; parentName: string | undefined };
  const stack: (ObjectFrame | null)[] = [];
  const tokens = /"(?:[^"\\]|\\[\s\S])*"|[{}\[\]]|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/g;
  for (const token of text.matchAll(tokens)) {
    const lexeme = token[0];
    const frame = stack.at(-1);
    if (lexeme === "{") {
      stack.push({ names: new Set(), parentName: frame?.name });
    } else if (lexeme === "[") {
      stack.push(null);
    } else if (lexeme === "}" || lexeme === "]") {
      stack.pop();
    } else if (lexeme.startsWith('"')) {
      let next = token.index + lexeme.length;
      while (/[ \t\r\n]/.test(text.charAt(next))) next++;
      if (text.charAt(next) !== ":") continue;
      const name = JSON.parse(lexeme) as string;
      if (!frame || frame.names.has(name)) throw new Error("Duplicate DSH owner member");
      frame.names.add(name);
      frame.name = name;
    } else {
      const decimal = frame?.name === "latitude" || frame?.name === "longitude" ||
        (frame?.name === "distanceMetres" && frame.parentName === "evidence");
      if (decimal ? !Number.isFinite(Number(lexeme)) : !exactWireInteger(lexeme)) {
        throw new Error("Invalid DSH owner number");
      }
    }
  }
  return document;
}
// Pinned Expo and browser fetch expose streams. A text-only bridge cannot
// establish a byte bound before allocating the complete reply. Reject it.
export async function readBoundedOwnerJSON(
  response: Response, maxTextLength: number, strictByteLimit?: number, signal?: AbortSignal,
  representation: "json" | "private-json" = "json",
): Promise<unknown> {
  const maxBytes = strictByteLimit ?? 3 * maxTextLength;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let complete = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;

  try {
    if (representation === "private-json" &&
      (response.headers.get("Cache-Control")?.toLowerCase() !== "no-store" ||
        response.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase() !== "application/json")) {
      throw new Error("Invalid private DSH owner representation");
    }
    const length = response.headers.get("Content-Length");
    const transfer = response.headers.get("Transfer-Encoding");
    const encoding = response.headers.get("Content-Encoding");
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > maxBytes || transfer !== null)) {
      throw new Error("Oversized or invalid DSH owner reply length");
    }
    // Fetch exposes decoded bytes; encoded wire lengths cannot be compared
    // against them. The decoded stream is always independently bounded.
    const expectedBytes = length !== null && (encoding === null || encoding.trim().toLowerCase() === "identity")
      ? Number(length) : undefined;
    const body = response.body;
    if (signal?.aborted || !body?.getReader || typeof TextDecoder !== "function") {
      throw new Error(signal?.aborted ? "DSH owner read cancelled" : "DSH owner reply stream unavailable");
    }
    const acquired = body.getReader();
    reader = acquired;
    const bytes = new Uint8Array(maxBytes);
    const expires = performance.now() + bodyDeadlineMs;
    let size = 0;
    const assertCurrent = () => {
      if (signal?.aborted) throw new Error("DSH owner read cancelled");
      if (performance.now() >= expires) throw new Error("DSH owner body deadline exceeded");
    };
    const stopped = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("DSH owner body deadline exceeded")), bodyDeadlineMs);
      if (signal) {
        onAbort = () => reject(new Error("DSH owner read cancelled"));
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
      }
    });
    const result = await Promise.race([
      stopped,
      (async () => {
        for (;;) {
          assertCurrent();
          const chunk = await acquired.read();
          assertCurrent();
          if (chunk.done) break;
          if (chunk.value.byteLength > maxBytes - size) throw new Error("Oversized DSH owner reply");
          bytes.set(chunk.value, size);
          size += chunk.value.byteLength;
        }
        if (expectedBytes !== undefined && size !== expectedBytes) throw new Error("DSH owner reply length mismatch");
        const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size));
        if (decoded.length > maxTextLength) throw new Error("Oversized DSH owner reply");
        return admitOwnerDocument(decoded);
      })(),
    ]);
    assertCurrent();
    complete = true;
    return result;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
    if (reader) {
      if (!complete) void discardStream(() => reader ?? null);
      reader.releaseLock();
    } else {
      // The enclosing response owner performs final unread-body cancellation
      // for rejected private representations; raw decoder callers still own
      // their supplied response.
      if (representation === "json") discardUnread(response);
    }
  }
}
