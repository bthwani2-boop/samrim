/** Merchant's bounded HTTP JSON body admission and disposal boundary. */
type Message = Pick<Request, "body" | "headers">;
type Cancelable = { cancel(): Promise<void> };
type Frame = { ceiling: number; expected: number | null };

async function cancelBestEffort(acquire: () => Cancelable | null): Promise<void> {
  try {
    await acquire()?.cancel();
  } catch {
    // Cleanup cannot replace an established outcome or delay rejection.
  }
}

export function discardMerchantResponse(response: Pick<Response, "body" | "bodyUsed">): void {
  void cancelBestEffort(() => {
    const body = response.body;
    return body && !body.locked && !response.bodyUsed ? body : null;
  });
}

function admitFrame(message: Message, limit: number): Frame | null {
  if (!Number.isSafeInteger(limit) || limit <= 0) return null;
  const { headers } = message;
  if (headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") return null;

  const length = headers.get("Content-Length");
  const transfer = headers.get("Transfer-Encoding");
  if (transfer !== null && (length !== null || transfer.toLowerCase() !== "chunked")) return null;

  const declared = length === null ? null : Number(length);
  if (length !== null && (!/^\d+$/.test(length) || !Number.isSafeInteger(declared) || declared === 0)) return null;

  const encoding = headers.get("Content-Encoding")?.toLowerCase() ?? null;
  if (encoding === null || encoding === "identity") {
    if (declared !== null && declared > limit) return null;
    return { ceiling: declared ?? limit, expected: declared };
  }

  // Fetch exposes decoded response bytes with potentially encoded wire length.
  // Requests are not transparently decoded at this boundary.
  if (!(message instanceof Response) || !["gzip", "deflate", "br", "zstd"].includes(encoding)) return null;
  return { ceiling: limit, expected: null };
}

async function consume(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  frame: Frame,
  lifetime: AbortSignal,
  finished: () => void,
): Promise<unknown> {
  const bytes = new Uint8Array(frame.ceiling);
  let used = 0;
  for (;;) {
    const chunk = await reader.read();
    if (lifetime.aborted) return null;
    if (chunk.done) {
      finished();
      if (frame.expected !== null && used !== frame.expected) return null;
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, used))) as unknown;
    }
    if (!(chunk.value instanceof Uint8Array) || chunk.value.byteLength > bytes.length - used) return null;
    bytes.set(chunk.value, used);
    used += chunk.value.byteLength;
  }
}

export async function readMerchantJSON(
  message: Message,
  signal: AbortSignal,
  limit: number,
  deadlineMs: number,
): Promise<unknown> {
  let body: ReadableStream<Uint8Array> | null = null;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let lifetime: AbortSignal | undefined;
  let interrupt: (() => void) | undefined;
  let complete = false;
  try {
    body = message.body;
    if (!body || body.locked) return null;
    const frame = admitFrame(message, limit);
    if (!frame || signal.aborted || !Number.isSafeInteger(deadlineMs) || deadlineMs <= 0 || deadlineMs > 2147483647) return null;

    reader = body.getReader();
    lifetime = AbortSignal.any([signal, AbortSignal.timeout(deadlineMs)]);
    const stopped = new Promise<null>(resolve => { interrupt = () => resolve(null); });
    if (interrupt) lifetime.addEventListener("abort", interrupt, { once: true });
    if (lifetime.aborted) return null;
    const result = await Promise.race([
      consume(reader, frame, lifetime, () => { complete = true; }),
      stopped,
    ]);
    return lifetime.aborted ? null : result;
  } catch {
    return null;
  } finally {
    if (lifetime && interrupt) lifetime.removeEventListener("abort", interrupt);
    if (reader) {
      const acquired = reader;
      if (!complete) void cancelBestEffort(() => acquired);
      try {
        acquired.releaseLock();
      } catch {
        // Preserve the admitted or rejected result.
      }
    } else {
      void cancelBestEffort(() => body && !body.locked ? body : null);
    }
  }
}

export function readMutationBody(request: Request, limit: number): Promise<unknown> {
  return readMerchantJSON(request, request.signal, limit, 2000);
}
