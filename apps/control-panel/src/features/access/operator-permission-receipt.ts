import { decodeHTTPText, discardResponse, parseJSONDocument, readBoundedBody } from "@bthwani/http-json";
import { canChangeOperatorPermissionRevision, type IdentityOperatorPermission, type OperatorPermissionChange } from "@bthwani/identity";

type Attempt = OperatorPermissionChange & { permission: IdentityOperatorPermission };
export type PermissionReceipt = "confirmed" | "invalid" | "denied" | "conflict" | "unknown";

/** Presentation receipt only. Identity remains the sole permission authority. */
export async function readOperatorPermissionReceipt(
  response: Response, command: Attempt, signal: AbortSignal, expiresAt: number,
): Promise<PermissionReceipt> {
  const current = () => !signal.aborted && performance.now() < expiresAt;
  try {
    if (!current() || response.redirected || ![200, 400, 401, 403, 404, 409].includes(response.status)) return "unknown";
    const document = await readBoundedBody(response, {
      mode: "json", signal, expiresAt, maxBytes: 4096, timeoutMs: 2000, allowEncoded: true,
      admitHeaders(headers) {
        const directives = headers.get("Cache-Control")?.split(",").map(value => value.trim().toLowerCase());
        if (!directives?.includes("no-store") ||
            directives.some(value => !["private", "no-store", "max-age=0"].includes(value))) {
          throw new Error("INVALID_PERMISSION_RECEIPT");
        }
      },
    }, bytes => parseJSONDocument(decodeHTTPText(bytes), "integer"));
    if (!current() || !document || typeof document !== "object" || Array.isArray(document)) return "unknown";
    const value = document as Record<string, unknown>;
    if (response.status === 200) {
      return Object.keys(value).length === 3 &&
        Object.hasOwn(value, "permission") && Object.hasOwn(value, "state") && Object.hasOwn(value, "version") &&
        canChangeOperatorPermissionRevision(command.state, command.expectedVersion) &&
        value.permission === command.permission && value.state === command.state &&
        value.version === command.expectedVersion + 1 ? "confirmed" : "unknown";
    }
    if (Object.keys(value).length !== 1 || !Object.hasOwn(value, "code")) return "unknown";
    if (response.status === 400 && value.code === "INVALID_REQUEST") return "invalid";
    if (response.status === 409 && value.code === "CONFLICT") return "conflict";
    if ((response.status === 401 && value.code === "UNAUTHORIZED") ||
        (response.status === 403 && value.code === "FORBIDDEN") ||
        (response.status === 404 && value.code === "NOT_FOUND")) return "denied";
    return "unknown";
  } catch {
    return "unknown";
  } finally {
    discardResponse(response);
  }
}
