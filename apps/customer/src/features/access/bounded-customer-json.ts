/** Bounded JSON admission at the Customer same-origin HTTP boundary. */
type Message = Pick<Request, "headers" | "body" | "signal">;
type Frame = { ceiling: number; expected: number | null };
type Cancelable = { cancel(): Promise<void> };

async function discard(acquire: () => Cancelable | null): Promise<void> {
  try {
    await acquire()?.cancel();
  } catch {
    // Disposal must not replace an established result.
  }
}

export function discardCustomerResponse(response: Pick<Response, "body" | "bodyUsed">): void {
  void discard(() => {
    const body = response.body;
    return body && !body.locked && !response.bodyUsed ? body : null;
  });
}

function admit(headers: Headers, limit: number, request: boolean): Frame | null {
  if (!Number.isSafeInteger(limit) || limit <= 0) return null;
  const media = headers.get("Content-Type");
  if (media === null || !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(media)) return null;

  const length = headers.get("Content-Length");
  const transfer = headers.get("Transfer-Encoding");
  if (transfer !== null && (length !== null || transfer.toLowerCase() !== "chunked")) return null;
  const declared = length === null ? null : Number(length);
  if (declared !== null && (!/^\d+$/.test(length ?? "") || !Number.isSafeInteger(declared) || declared <= 0)) return null;

  const encoding = headers.get("Content-Encoding")?.toLowerCase() ?? null;
  if (encoding === null || encoding === "identity") {
    if (declared !== null && declared > limit) return null;
    return { ceiling: declared ?? limit, expected: declared };
  }
  // Fetch decodes response bytes; Content-Length still describes the wire.
  // Incoming requests do not have that guarantee.
  if (request || !["gzip", "deflate", "br", "zstd"].includes(encoding)) return null;
  return { ceiling: limit, expected: null };
}

async function consume(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  frame: Frame,
  signal: AbortSignal,
  onEnd: () => void,
): Promise<Uint8Array | null> {
  const buffer = new Uint8Array(frame.ceiling);
  let used = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (signal.aborted) return null;
    if (done) {
      onEnd();
      if (frame.expected !== null && frame.expected !== used) return null;
      return buffer.subarray(0, used);
    }
    if (!(value instanceof Uint8Array) || value.byteLength > buffer.byteLength - used) return null;
    buffer.set(value, used);
    used += value.byteLength;
  }
}

/** For fixed same-origin receipts, admit the exact emitted document before
 * JSON.parse can erase duplicate members, a BOM or alternate spellings. */
export async function readBoundedCustomerJSON(
  message: Message,
  limit = 8192,
  expectedDocument?: string,
): Promise<unknown> {
  let body: ReadableStream<Uint8Array> | null = null;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let lifetime: AbortSignal | undefined;
  let interrupt: (() => void) | undefined;
  let ended = false;

  try {
    body = message.body;
    if (!body || body.locked) return null;
    const signal = message.signal;
    const frame = admit(message.headers, limit, message instanceof Request);
    if (!frame || signal.aborted) return null;

    reader = body.getReader();
    lifetime = AbortSignal.any([signal, AbortSignal.timeout(2000)]);
    const stopped = new Promise<null>(resolve => { interrupt = () => resolve(null); });
    if (interrupt) lifetime.addEventListener("abort", interrupt, { once: true });
    if (lifetime.aborted) return null;
    const bytes = await Promise.race([
      consume(reader, frame, lifetime, () => { ended = true; }),
      stopped,
    ]);
    if (bytes === null || lifetime.aborted) return null;
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: expectedDocument !== undefined }).decode(bytes);
    if (expectedDocument !== undefined && text !== expectedDocument) return null;
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  } finally {
    if (lifetime && interrupt) lifetime.removeEventListener("abort", interrupt);
    if (reader) {
      const acquired = reader;
      if (!ended) void discard(() => acquired);
      try {
        acquired.releaseLock();
      } catch {
        // Cleanup must not alter the admitted or rejected result.
      }
    } else {
      void discard(() => body && !body.locked ? body : null);
    }
  }
}
