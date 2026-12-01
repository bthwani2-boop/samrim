/** Domain-neutral bounded same-origin HTTP JSON admission. */
type Message = Pick<Request, "headers" | "body">;
type Options = Readonly<{
  direction: "request" | "response";
  signal: AbortSignal;
  maxBytes: number;
  timeoutMs: number;
  expectedDocument?: string;
}>;
type Frame = { ceiling: number; expected: number | null };
type Cancelable = { cancel(): Promise<void> };

async function discard(acquire: () => Cancelable | null): Promise<void> {
  try {
    await acquire()?.cancel();
  } catch {
    // Cleanup cannot change the established outcome.
  }
}

export function discardResponse(response: Pick<Response, "body" | "bodyUsed">): void {
  void discard(() => {
    const body = response.body;
    return body && !body.locked && !response.bodyUsed ? body : null;
  });
}

/** One UTF-8 JSON representation, with no ambiguous or unsupported parameters. */
export function admitsJSONMediaType(headers: Headers): boolean {
  const media = headers.get("Content-Type");
  return media !== null && /^application\/json(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:utf-8|"utf-8"))?$/i.test(media);
}

function admitFrame(headers: Headers, options: Options): Frame | null {
  const { maxBytes, timeoutMs, direction } = options;
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647) return null;
  if (!admitsJSONMediaType(headers)) return null;
  const length = headers.get("Content-Length");
  const transfer = headers.get("Transfer-Encoding");
  if (transfer !== null && (length !== null || transfer.toLowerCase() !== "chunked")) return null;
  const declared = length === null ? null : Number(length);
  if (declared !== null && (!/^\d+$/.test(length ?? "") || !Number.isSafeInteger(declared) || declared <= 0)) return null;

  const encoding = headers.get("Content-Encoding")?.toLowerCase() ?? null;
  if (encoding === null || encoding === "identity") {
    if (declared !== null && declared > maxBytes) return null;
    return { ceiling: declared ?? maxBytes, expected: declared };
  }
  // Fetch decodes response bytes; the wire length is not the decoded length.
  // A request body has no such guarantee.
  if (direction !== "response" || !["gzip", "deflate", "br", "zstd"].includes(encoding)) return null;
  return { ceiling: maxBytes, expected: null };
}

type NumberProfile = "integer" | "decimal" | "finite";
type NumberPolicy = NumberProfile | ((member: string | undefined, parent: string | undefined) => NumberProfile);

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
  // Native JSON owns grammar. Check every original string and number token
  // before returning the parsed document, including names, values and arrays.
  const value: unknown = JSON.parse(text);
  type ObjectFrame = { names: Set<string>; member?: string; parent: string | undefined };
  const objects: (ObjectFrame | null)[] = [];
  const tokens = /"(?:[^"\\]|\\[\s\S])*"|[{}\[\]]|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/g;
  for (const { 0: lexeme, index } of text.matchAll(tokens)) {
    const frame = objects.at(-1);
    switch (lexeme) {
      case "{": objects.push({ names: new Set<string>(), parent: frame?.member }); continue;
      case "[": objects.push(null); continue;
      case "}":
      case "]": objects.pop(); continue;
    }
    if (!lexeme.startsWith('"')) {
      const profile = typeof numbers === "function" ? numbers(frame?.member, frame?.parent) : numbers;
      if (!admitsWireNumber(lexeme, profile)) throw new Error("Invalid JSON wire number");
      continue;
    }
    const decoded = JSON.parse(lexeme) as string;
    // UTF-8 decoding alone cannot reject lone surrogates introduced by JSON
    // escapes. In Unicode mode a valid surrogate pair is one code point.
    if (/[\uD800-\uDFFF]/u.test(decoded)) throw new Error("Invalid JSON Unicode string");
    let next = index + lexeme.length;
    while (/[ \t\r\n]/.test(text.charAt(next))) next++;
    if (text.charAt(next) !== ":") continue;
    if (!frame || frame.names.has(decoded)) throw new Error("Ambiguous JSON member");
    frame.names.add(decoded);
    frame.member = decoded;
  }
  return value;
}

async function consume(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  frame: Frame,
  current: () => boolean,
  onEnd: () => void,
): Promise<Uint8Array | null> {
  const buffer = new Uint8Array(frame.ceiling);
  let used = 0;
  while (current()) {
    const { done, value } = await reader.read();
    if (done) onEnd();
    if (!current()) return null;
    if (done) {
      return frame.expected === null || frame.expected === used ? buffer.subarray(0, used) : null;
    }
    if (!(value instanceof Uint8Array) || value.byteLength > buffer.length - used) return null;
    buffer.set(value, used);
    used += value.byteLength;
  }
  return null;
}

/** Admit one bounded JSON document; domain owners still validate its meaning. */
export async function readBoundedJSON(message: Message, options: Options): Promise<unknown> {
  const started = performance.now();
  let body: ReadableStream<Uint8Array> | null = null;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let lifetime: AbortSignal | undefined;
  let interrupt: (() => void) | undefined;
  let ended = false;
  let finished = false;
  try {
    body = message.body;
    if (!body || body.locked) return null;
    const frame = admitFrame(message.headers, options);
    if (!frame || options.signal.aborted) return null;
    const expires = started + options.timeoutMs;
    if (performance.now() >= expires) return null;
    reader = body.getReader();
    const remaining = Math.ceil(expires - performance.now());
    if (remaining <= 0) return null;
    const signal = AbortSignal.any([options.signal, AbortSignal.timeout(remaining)]);
    lifetime = signal;
    // Timers interrupt a pending read; monotonic time also rejects ready
    // microtasks that outlive the deadline before a timer callback can run.
    const current = () => !finished && !signal.aborted && performance.now() < expires;
    const stopped = new Promise<null>(resolve => { interrupt = () => resolve(null); });
    if (interrupt) signal.addEventListener("abort", interrupt, { once: true });
    if (!current()) return null;
    const bytes = await Promise.race([consume(reader, frame, current, () => { ended = true; }), stopped]);
    if (bytes === null || !current()) return null;
    // RFC8259 senders must not add a BOM. Preserve it in the decoded text
    // so native JSON rejects it rather than silently normalizing the wire.
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    if (!current() || (options.expectedDocument !== undefined && text !== options.expectedDocument)) return null;
    const result = parseJSONDocument(text);
    return current() ? result : null;
  } catch {
    return null;
  } finally {
    finished = true;
    if (lifetime && interrupt) lifetime.removeEventListener("abort", interrupt);
    if (reader) {
      const acquired = reader;
      if (!ended) void discard(() => acquired);
      try {
        acquired.releaseLock();
      } catch {
        // Preserve the admitted or rejected outcome.
      }
    } else {
      void discard(() => body && !body.locked ? body : null);
    }
  }
}
