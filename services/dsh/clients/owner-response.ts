import { createHttpDeadline, decodeHTTPText, discardResponse, HttpBodyError, parseJSONDocument, readBoundedBody } from "@bthwani/http-json";
import { DshPublicError } from "./owner-error.ts";

const bodyDeadlineMs = 5_000;

// Header acquisition and the separately documented body-read phase retain
// distinct budgets. A timer wakes stalled I/O; the monotonic deadline is the
// admission authority even when a ready microtask runs before that timer.
const headerDeadlineMs = 10_000;

export async function fetchOwnerHeaders(input: string | URL, init: RequestInit): Promise<Response> {
  const caller = init.signal;
  const stale = () => new DshPublicError(0, "OWNER_RESPONSE_STALE");
  const expired = () => new Error("DSH owner header deadline exceeded");
  if (caller?.aborted) throw stale();

  const lifetime = createHttpDeadline(headerDeadlineMs);
  const transport = new AbortController();
  const current = () => !transport.signal.aborted && !caller?.aborted && lifetime.remaining() > 0;
  const failure = () => caller?.aborted ? stale() : expired();
  let rejectStopped!: (error: Error) => void;
  const stopped = new Promise<never>((_, reject) => { rejectStopped = reject; });

  function interrupt(error: Error): void {
    if (transport.signal.aborted) return;
    rejectStopped(error);
    transport.abort();
  }

  const onAbort = () => interrupt(stale());
  caller?.addEventListener("abort", onAbort, { once: true });
  const deadline = setTimeout(() => interrupt(failure()), headerDeadlineMs);
  let outcome: { ok: true; response: Response } | { ok: false; error: unknown };
  try {
    const pending = (async () => {
      if (!current()) {
        const error = failure();
        interrupt(error);
        throw error;
      }
      const response = await fetch(input, { ...init, signal: transport.signal });
      // A fetch may resolve after losing the race. Its unread body still
      // belongs here, not to a consumer that never received the response.
      if (!current()) {
        discardResponse(response);
        const error = failure();
        interrupt(error);
        throw error;
      }
      return response;
    })();
    outcome = { ok: true, response: await Promise.race([pending, stopped]) };
  } catch (error) {
    outcome = { ok: false, error };
  } finally {
    clearTimeout(deadline);
    caller?.removeEventListener("abort", onAbort);
  }
  // Transfer ownership only after cleanup and the final lifetime sample.
  // An expired exchange cannot publish a response or establish a refusal.
  if (!current()) {
    if (outcome.ok) discardResponse(outcome.response);
    if (!transport.signal.aborted) transport.abort();
    throw failure();
  }
  if (!outcome.ok) throw outcome.error;
  return outcome.response;
}

// The response boundary owns unread bodies. The bounded decoder owns its
// acquired reader, including cancellation before releasing the lock.
export async function consumeOwnerResponse<T>(
  response: Response, consume: () => Promise<T>,
): Promise<T> {
  try {
    return await consume();
  } finally {
    discardResponse(response);
  }
}

// DSH owns its independent text/byte limits and numeric wire policy, not the stream engine.
export async function readBoundedOwnerJSON(
  response: Response, maxTextLength: number, strictByteLimit?: number, signal?: AbortSignal,
  representation: "json" | "private-json" = "json",
): Promise<unknown> {
  try {
    return await readBoundedBody(response, {
      mode: "json", maxBytes: strictByteLimit ?? 3 * maxTextLength, timeoutMs: bodyDeadlineMs, signal: signal ?? null,
      allowEncoded: true, boundEncoded: true, discardUnacquired: representation === "json",
      admitHeaders(headers) {
        if (!Number.isSafeInteger(maxTextLength) || maxTextLength <= 0) throw new Error("Invalid DSH owner reply bounds");
        if (representation === "private-json" && headers.get("Cache-Control")?.toLowerCase() !== "no-store") throw new Error("Invalid DSH owner representation");
      },
    }, bytes => parseJSONDocument(decodeHTTPText(bytes, maxTextLength), (member, parent) =>
      member === "latitude" || member === "longitude" || (member === "distanceMetres" && parent === "evidence") ? "finite" : "integer"));
  } catch (error) {
    if (error instanceof HttpBodyError && error.kind === "bounds") throw new Error("Oversized DSH owner reply", { cause: error });
    throw error;
  }
}
