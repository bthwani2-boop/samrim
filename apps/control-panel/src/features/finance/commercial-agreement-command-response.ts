import { discardResponse, readBoundedBody, readBoundedJSON } from "@bthwani/http-json";

// The same-origin Finance BFF returns private empty 204 acknowledgements
// or an exact one-field rejection document. Unknown or interrupted results
// retain the existing operation identity and require owner readback.
export async function admitFinanceAgreementResponse(
  response: Response, signal: AbortSignal,
): Promise<"readback" | "rejected" | "uncertain"> {
  try {
    signal.throwIfAborted();
    if (response.headers.get("Cache-Control")?.toLowerCase() !== "private, no-store, max-age=0") return "uncertain";
    const status = response.status;
    if (status === 204) {
      if (response.headers.has("Content-Length")) return "uncertain";
      await readBoundedBody(response, { mode: "empty", maxBytes: 0, timeoutMs: 2000, signal, requireNullBody: true }, () => null);
      signal.throwIfAborted();
      return "readback";
    }
    if (![400, 401, 403, 404, 409].includes(status)) return "uncertain";
    const document = await readBoundedJSON(response, { direction: "response", maxBytes: 4096, timeoutMs: 2000, signal });
    signal.throwIfAborted();
    if (!document || typeof document !== "object" || Array.isArray(document) ||
        Object.keys(document).length !== 1 || !Object.hasOwn(document, "code") || !("code" in document)) return "uncertain";
    const code = document.code;
    return code === "AGREEMENT_COMMAND_REJECTED" ||
      (status === 400 && code === "INVALID_REQUEST") ||
      (status === 401 && code === "UNAUTHENTICATED") ||
      (status === 403 && code === "FORBIDDEN") ? "rejected" : "uncertain";
  } catch {
    return "uncertain";
  } finally {
    discardResponse(response);
  }
}
