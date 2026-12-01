import { consumeOwnerResponse, fetchOwnerHeaders, isPublicId, readBoundedOwnerJSON } from "@bthwani/dsh";
import { isIdentityActorId } from "@bthwani/identity";

type PolicyMethod = "GET" | "PATCH" | "POST";
type PolicyReply =
  | { status: 200; document: unknown }
  | { status: 400 | 401 | 403 | 409; document: null };

const maxReplyBytes = 65_536;
const deadlineMs = 10_000;
const route = /^\/api\/policies\/cities\/([^/?]+)(?:(?:\/store-registration\/(?:DIRECT|MARKETPLACE))?(?:\?delivery=1|\?history=1&limit=10(?:&beforeVersion=[1-9][0-9]{0,18})?)?|\?fulfillment=(?:DIRECT|MARKETPLACE))$/u;

function invalid(): Error { return new Error("DSH policy owner response invalid"); }

export function policyRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// The same-origin BFF emits a private cache directive list, whereas the
// direct DSH owner emits its exact private-json representation.
function admitsJSON(reply: Response): boolean {
  return reply.headers.get("Cache-Control")?.split(",")
    .some(value => value.trim().toLowerCase() === "no-store") === true
    && reply.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase() === "application/json";
}

function definitiveStatus(status: number, document: unknown): status is 400 | 401 | 403 | 409 {
  if (!policyRecord(document) || Object.keys(document).length !== 1 || !Object.hasOwn(document, "code")) return false;
  return (status === 400 && document.code === "INVALID_REQUEST")
    || (status === 401 && document.code === "UNAUTHORIZED")
    || (status === 403 && document.code === "FORBIDDEN")
    || (status === 409 && document.code === "VERSION_CONFLICT");
}

/** Same-origin Operator BFF, one bounded private response lifetime for every policy. */
export async function requestPolicyOwner(
  endpoint: string, actorId: string, method: PolicyMethod = "GET",
  change?: unknown, signal?: AbortSignal,
): Promise<PolicyReply> {
  if (typeof endpoint !== "string" || !isPublicId(route.exec(endpoint)?.[1]) || /\s/u.test(endpoint) || !isIdentityActorId(actorId)) {
    throw new Error("Invalid policy scope");
  }
  const deadline = new AbortController();
  const lifetime = signal ? AbortSignal.any([deadline.signal, signal]) : deadline.signal;
  if (lifetime.aborted) throw invalid();
  const timer = setTimeout(() => deadline.abort(), deadlineMs);
  try {
    const reply = await fetchOwnerHeaders(endpoint, {
      method, credentials: "same-origin", cache: "no-store", redirect: "error", signal: lifetime,
      headers: {
        "X-BThwani-Operator": encodeURIComponent(actorId),
        ...(method === "GET" ? {} : { "Content-Type": "application/json" }),
      },
      ...(method === "GET" ? {} : { body: JSON.stringify(change) }),
    });
    return await consumeOwnerResponse(reply, async () => {
      const status = reply.status;
      const success = status === 200;
      if ((!success && ![400, 401, 403, 409].includes(status)) || !admitsJSON(reply)) throw invalid();
      const limit = success ? maxReplyBytes : 4096;
      const document = await readBoundedOwnerJSON(reply, limit, limit, lifetime);
      if (lifetime.aborted) throw invalid();
      if (success) return { status: 200, document };
      if (!definitiveStatus(status, document)) throw invalid();
      return { status, document: null };
    });
  } catch {
    throw invalid();
  } finally {
    clearTimeout(timer);
  }
}
