import {
  type CaptainStandingStatus, captainStandingStatuses, consumeOwnerResponse, fetchOwnerHeaders,
  isCaptainStandingActorId, isOperatorCaptainCursor,
  type OperatorCaptainStanding, type OperatorCaptainStandingChange, type OperatorCaptainStandingPage,
  operatorCaptainStandingChangeFrom, operatorCaptainStandingFrom, operatorCaptainStandingPageFrom,
  readBoundedOwnerJSON,
} from "@bthwani/dsh";
import { isIdentityActorId } from "@bthwani/identity";

export const captainStatusLabels: Readonly<Record<CaptainStandingStatus, string>> = {
  PENDING: "بانتظار المراجعة",
  APPROVED: "معتمد",
  SUSPENDED: "موقوف",
  REVOKED: "ملغى",
};
const pageLimit = 20;
const replyLimit = 32768;
const unavailable = () => new Error("تعذّر تأكيد استجابة خدمة الكباتن. أعد المحاولة.");
const invalidScope = () => new Error("نطاق مراجعة الكابتن غير صالح.");

type RefusalStatus = 400 | 401 | 403 | 404 | 409;
type PrivateReply = { status: 200; document: unknown } | { status: RefusalStatus; document: null };
const refusalCodes = {
  400: "INVALID_REQUEST", 401: "UNAUTHORIZED", 403: "FORBIDDEN", 404: "NOT_FOUND", 409: "CONFLICT",
} as const;
function isRefusal(status: number): status is RefusalStatus {
  return Object.hasOwn(refusalCodes, status);
}
function refusalMatches(document: unknown, status: RefusalStatus): boolean {
  return typeof document === "object" && document !== null && !Array.isArray(document) &&
    Object.keys(document).length === 1 && "code" in document && document.code === refusalCodes[status];
}
function bindingFor(operatorId: string): string {
  if (!isIdentityActorId(operatorId)) throw invalidScope();
  return encodeURIComponent(operatorId);
}
export function captainProfilePath(actorId: unknown): string | undefined {
  return isCaptainStandingActorId(actorId) ? `/captains/${encodeURIComponent(actorId)}` : undefined;
}
function detailPath(actorId: string): string {
  const profile = captainProfilePath(actorId);
  if (!profile) throw invalidScope();
  return `/api${profile}/standing`;
}
function admitsPrivateJSON(response: Response): boolean {
  return !response.redirected &&
    response.headers.get("Cache-Control")?.split(",").some(value => value.trim().toLowerCase() === "no-store") === true &&
    response.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase() === "application/json";
}

async function exchange<T>(
  path: string, operatorId: string, signal: AbortSignal, project: (reply: PrivateReply) => T,
  change?: OperatorCaptainStandingChange,
): Promise<T> {
  const binding = bindingFor(operatorId);
  const expiresAt = performance.now() + 10000;
  const lifetime = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
  function requireCurrent() {
    lifetime.throwIfAborted();
    if (performance.now() >= expiresAt) throw unavailable();
  }
  requireCurrent();
  const response = await fetchOwnerHeaders(path, {
    method: change === undefined ? "GET" : "PATCH",
    credentials: "same-origin", cache: "no-store", redirect: "error", signal: lifetime,
    headers: {
      "X-BThwani-Operator": binding,
      ...(change === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(change === undefined ? {} : { body: JSON.stringify(change) }),
  });
  const result = await consumeOwnerResponse<T>(response, async () => {
    requireCurrent();
    const status = response.status;
    if (!admitsPrivateJSON(response) || (status !== 200 && !isRefusal(status)) ||
      (status === 200 && response.headers.get("X-BThwani-Operator") !== binding)) throw unavailable();
    const document = await readBoundedOwnerJSON(response, replyLimit, replyLimit, lifetime);
    requireCurrent();
    if (status === 200) return project({ status, document });
    if (!isRefusal(status) || !refusalMatches(document, status)) throw unavailable();
    return project({ status, document: null });
  });
  requireCurrent();
  return result;
}
function readDocument(reply: PrivateReply): unknown {
  if (reply.status === 200) return reply.document;
  if (reply.status === 401) throw new Error("انتهت جلسة المشغّل. سجّل الدخول مجددًا.");
  if (reply.status === 403) throw new Error("لا تملك صلاحية العمليات المطلوبة.");
  if (reply.status === 404) throw new Error("لا يوجد طلب كابتن بهذا المعرّف.");
  throw unavailable();
}
export async function readCaptainPage(
  status: CaptainStandingStatus, cursor: string | undefined, operatorId: string, signal: AbortSignal,
): Promise<OperatorCaptainStandingPage> {
  if (!captainStandingStatuses.includes(status) || (cursor !== undefined && !isOperatorCaptainCursor(cursor, status))) throw invalidScope();
  const query = new URLSearchParams({ status, limit: String(pageLimit) });
  if (cursor !== undefined) query.set("cursor", cursor);
  return exchange("/api/captains?" + query, operatorId, signal, reply => {
    const page = operatorCaptainStandingPageFrom(readDocument(reply), status, pageLimit, cursor);
    if (!page) throw unavailable();
    return page;
  });
}
export async function readCaptainStanding(
  actorId: string, operatorId: string, signal: AbortSignal,
): Promise<OperatorCaptainStanding> {
  return exchange(detailPath(actorId), operatorId, signal, reply => {
    const standing = operatorCaptainStandingFrom(readDocument(reply));
    if (!standing || standing.actorId !== actorId) throw unavailable();
    return standing;
  });
}

type CaptainReviewOutcome =
  | { status: "confirmed"; standing: OperatorCaptainStanding }
  | { status: "denied"; httpStatus: 401 | 403 }
  | { status: "conflict" | "rejected" | "unknown" };

export async function submitCaptainStanding(
  actorId: string, operatorId: string, change: OperatorCaptainStandingChange, signal: AbortSignal,
): Promise<CaptainReviewOutcome> {
  const submitted = operatorCaptainStandingChangeFrom(change);
  if (!isCaptainStandingActorId(actorId) || !submitted) return { status: "rejected" };
  try {
    return await exchange<CaptainReviewOutcome>(detailPath(actorId), operatorId, signal, reply => {
      if (reply.status === 401 || reply.status === 403) return { status: "denied", httpStatus: reply.status };
      if (reply.status === 400) return { status: "rejected" };
      if (reply.status === 409) return { status: "conflict" };
      const standing = reply.status === 200 ? operatorCaptainStandingFrom(reply.document) : undefined;
      if (!standing || standing.actorId !== actorId || standing.status !== submitted.status ||
        standing.version !== submitted.expectedVersion + 1) return { status: "unknown" };
      return { status: "confirmed", standing };
    }, submitted);
  } catch { return { status: "unknown" }; }
}
