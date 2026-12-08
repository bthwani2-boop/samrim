import {
  type AcceptDispatchOfferReceipt,
  type CaptainActiveAssignment,
  type CaptainActiveAssignmentView,
  type CaptainDispatchOffer,
  type CaptainDispatchOfferList,
  type CaptainStanding,
  captainStandingFrom,
  type DeclineDispatchOfferReceipt,
  DshPublicError,
  isDshOperationId,
  parseCaptainActiveAssignmentView,
  parseCaptainDispatchOfferList,
} from "@bthwani/dsh";
import { captureJsonRecord } from "@bthwani/http-json";
import { withLockedRecoveryGeneration, withNativeRecoveryLock } from "@bthwani/recovery-lock";
import { createCaptainAccessLifetime } from "../access/access-lifetime.ts";

type Receipt<T> = Readonly<{ value: T; expiresAt: number }>;

export type CaptainDispatchClient = Readonly<{
  getActiveAssignment?: (expected: CaptainStanding, signal: AbortSignal) => Promise<Receipt<CaptainActiveAssignmentView>>;
  listOffers: (expected: CaptainStanding, signal: AbortSignal) => Promise<Receipt<CaptainDispatchOfferList>>;
  acceptOffer: (
    expected: CaptainStanding,
    offerId: string,
    assignmentId: string,
    operationId: string,
    signal: AbortSignal,
  ) => Promise<Receipt<AcceptDispatchOfferReceipt>>;
  declineOffer: (
    expected: CaptainStanding,
    offerId: string,
    operationId: string,
    signal: AbortSignal,
  ) => Promise<Receipt<DeclineDispatchOfferReceipt>>;
}>;

export type CaptainDispatchRecoveryPort = Readonly<{
  digest: (value: string) => Promise<string>;
  read: (key: string) => Promise<string | null>;
  write: (key: string, raw: string | null) => Promise<void>;
  lock: <T>(key: string, action: () => Promise<T>, signal?: AbortSignal) => Promise<T>;
}>;

export type PendingDispatchAttempt = Readonly<{
  actorId: string;
  offerId: string;
  kind: "accept" | "decline";
  operationId: string;
  assignmentId: string | null;
}>;

type Ready = Readonly<{
  kind: "ready";
  activeAssignment: CaptainActiveAssignment | null;
  offers: readonly CaptainDispatchOffer[];
  expiresAt: number;
  refreshing: boolean;
  actingOfferId: string | null;
  pendingRecovery: PendingDispatchAttempt | null;
  actionFeedback: string | null;
  actionError: string | null;
}>;

export type CaptainDispatchView = Ready | Readonly<{ kind: "checking" }> | Readonly<{ kind: "unavailable" }>;

const checking: CaptainDispatchView = Object.freeze({ kind: "checking" } as const);

class DispatchRecoveryError extends Error {
  constructor(code: string) {
    super(code);
    this.name = "DispatchRecoveryError";
  }
}

async function sha256Hex(port: CaptainDispatchRecoveryPort, value: string): Promise<string> {
  const digest = await port.digest(value);
  if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)) {
    throw new DispatchRecoveryError("DISPATCH_RECOVERY_DIGEST_INVALID");
  }
  return digest;
}

async function deriveJournalKey(port: CaptainDispatchRecoveryPort, actorId: string): Promise<string> {
  const hash = await sha256Hex(port, `bthwani:captain-dispatch-journal:v1:${actorId}`);
  return `bthwani.captain.dispatch.recovery.v1.${hash.slice(0, 32)}`;
}

async function deriveDispatchAttempt(
  port: CaptainDispatchRecoveryPort,
  actorId: string,
  offerId: string,
  kind: "accept" | "decline",
): Promise<PendingDispatchAttempt> {
  const hash = await sha256Hex(port, `bthwani:captain-dispatch:v1:${kind}:${actorId}:${offerId}`);
  const token = hash.slice(0, 40);
  return Object.freeze({
    actorId,
    offerId,
    kind,
    operationId: `${kind === "accept" ? "op-acc" : "op-dec"}-${token}`,
    assignmentId: kind === "accept" ? `assign-${token}` : null,
  });
}

function parsePendingAttempt(raw: string | null, expectedActorId: string): PendingDispatchAttempt | null {
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new DispatchRecoveryError("DISPATCH_RECOVERY_JOURNAL_INVALID");
  }
  const fields = captureJsonRecord(parsed, ["actorId", "offerId", "kind", "operationId", "assignmentId"]);
  if (
    !fields ||
    fields.actorId !== expectedActorId ||
    !isDshOperationId(fields.offerId) ||
    (fields.kind !== "accept" && fields.kind !== "decline") ||
    !isDshOperationId(fields.operationId) ||
    (fields.kind === "accept" ? !isDshOperationId(fields.assignmentId) : fields.assignmentId !== null)
  ) {
    throw new DispatchRecoveryError("DISPATCH_RECOVERY_JOURNAL_INVALID");
  }
  return Object.freeze({
    actorId: fields.actorId,
    offerId: fields.offerId,
    kind: fields.kind,
    operationId: fields.operationId,
    assignmentId: fields.kind === "accept" ? (fields.assignmentId as string) : null,
  });
}

function createDefaultRecoveryPort(): CaptainDispatchRecoveryPort {
  const store = new Map<string, string>();
  return Object.freeze({
    async digest(value: string): Promise<string> {
      if (!globalThis.crypto?.subtle) {
        throw new DispatchRecoveryError("DISPATCH_RECOVERY_CRYPTO_UNAVAILABLE");
      }
      const bytes = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
      return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
    },
    async read(key: string): Promise<string | null> {
      return store.get(key) ?? null;
    },
    async write(key: string, raw: string | null): Promise<void> {
      if (raw === null) store.delete(key);
      else store.set(key, raw);
    },
    lock<T>(key: string, action: () => Promise<T>, signal?: AbortSignal): Promise<T> {
      return withNativeRecoveryLock("android", key, signal, action);
    },
  });
}

type ActionOutcome =
  | Readonly<{ kind: "none" }>
  | Readonly<{ kind: "missing"; pendingRecovery: PendingDispatchAttempt | null }>
  | Readonly<{ kind: "expired"; offerId: string; pendingRecovery: PendingDispatchAttempt | null }>
  | Readonly<{ kind: "blocked"; pendingRecovery: PendingDispatchAttempt }>
  | Readonly<{ kind: "settled"; offerId: string; expiresAt: number; feedback: string }>
  | Readonly<{ kind: "rejected"; offerId: string; conflict: boolean }>;

/** One verified presentation lifetime for Captain dispatch offers. Never retains
 * stale offer lists across visits, expiry, or denial, while preserving durable
 * operation identity for unknown-outcome settlement via @bthwani/recovery-lock.
 * DSH remains the sole dispatch authority. */
export function createCaptainDispatchAccess(
  standing: CaptainStanding,
  client: CaptainDispatchClient,
  now?: () => number,
  recovery?: CaptainDispatchRecoveryPort,
) {
  const expected = Object.freeze(captainStandingFrom(standing, standing.actorId));
  const readNow = now ?? Date.now;
  const recoveryPort = recovery ?? createDefaultRecoveryPort();
  let snapshot: CaptainDispatchView = checking;
  const listeners = new Set<() => void>();
  const lifetime = createCaptainAccessLifetime(
    () => {
      // Presentation hides stale views on blur/suspend; durable unknown-outcome
      // attempts remain in the locked recovery journal for exact replay.
      publish(checking);
    },
    visit => {
      void load(visit);
    },
    visit => {
      void load(visit);
    },
    readNow,
  );

  function publish(next: CaptainDispatchView) {
    if (snapshot === next) return;
    snapshot = next;
    for (const notify of listeners) notify();
  }

  function currentExpiry(at: number) {
    return Number.isSafeInteger(at) && lifetime.isLive(at);
  }

  function getSnapshot(): CaptainDispatchView {
    return !lifetime.visible() || (snapshot.kind === "ready" && !currentExpiry(snapshot.expiresAt)) ? checking : snapshot;
  }

  function rejectRead() {
    lifetime.clearExpiry();
    publish(Object.freeze({ kind: "unavailable" }));
  }

  function publishReady(visit: object, next: Ready) {
    lifetime.scheduleExpiry(visit, next.expiresAt, () => {
      if (snapshot !== next) return;
      publish(checking);
      void load(visit);
    });
    publish(next);
  }

  async function withJournal<R>(
    signal: AbortSignal,
    action: (generation: Readonly<{
      attempt: PendingDispatchAttempt | null;
      replace: (next: PendingDispatchAttempt | null) => Promise<void>;
    }>) => Promise<R>,
  ): Promise<R> {
    const key = await deriveJournalKey(recoveryPort, expected.actorId);
    const check = () => signal.throwIfAborted();
    check();
    return recoveryPort.lock(
      key,
      () =>
        withLockedRecoveryGeneration<PendingDispatchAttempt, R>(
          {
            read: () => recoveryPort.read(key),
            write: raw => recoveryPort.write(key, raw),
            capture: raw => parsePendingAttempt(raw, expected.actorId),
            encode: value => JSON.stringify(value),
            check,
            changed: () => new DispatchRecoveryError("DISPATCH_RECOVERY_CHANGED"),
            unconfirmed: () => new DispatchRecoveryError("DISPATCH_RECOVERY_UNCONFIRMED"),
          },
          generation =>
            action(
              Object.freeze({
                get attempt() {
                  return generation.attempt;
                },
                replace: next => generation.replace(next, check),
              }),
            ),
        ),
      signal,
    );
  }

  function load(visit: object, feedback: string | null = null) {
    return lifetime.run(visit, {
      timeout: 20_000,
      start() {
        const prior = getSnapshot();
        if (prior.kind === "ready") {
          publishReady(visit, Object.freeze({ ...prior, refreshing: true, actionError: null }));
        } else {
          lifetime.clearExpiry();
          publish(checking);
        }
      },
      async task(signal) {
        let pendingRecovery = await withJournal(signal, async generation => generation.attempt);
        signal.throwIfAborted();
        let activeAssignment: CaptainActiveAssignment | null = null;
        let earliestExpiry = Number.POSITIVE_INFINITY;
        if (typeof client.getActiveAssignment === "function") {
          const activeResult = await client.getActiveAssignment(expected, signal);
          signal.throwIfAborted();
          const parsedActive = parseCaptainActiveAssignmentView(activeResult.value, expected.actorId);
          if (!currentExpiry(activeResult.expiresAt)) {
            throw new DshPublicError(502, "INVALID_CAPTAIN_ACTIVE_ASSIGNMENT");
          }
          earliestExpiry = Math.min(earliestExpiry, activeResult.expiresAt);
          activeAssignment = parsedActive.assignment;
        }
        if (activeAssignment !== null) {
          if (pendingRecovery?.kind === "accept" && pendingRecovery.assignmentId === activeAssignment.assignmentId) {
            await withJournal(signal, async generation => {
              if (generation.attempt?.assignmentId === activeAssignment!.assignmentId) {
                await generation.replace(null);
              }
            });
            pendingRecovery = null;
          }
          return {
            activeAssignment,
            offers: Object.freeze([]) as readonly CaptainDispatchOffer[],
            expiresAt: earliestExpiry,
            pendingRecovery,
          };
        }
        const result = await client.listOffers(expected, signal);
        signal.throwIfAborted();
        const parsed = parseCaptainDispatchOfferList(result.value, expected.actorId);
        if (!currentExpiry(result.expiresAt)) throw new DshPublicError(502, "INVALID_DISPATCH_OFFER_LIST");
        return {
          activeAssignment: null,
          offers: parsed.items,
          expiresAt: Math.min(earliestExpiry, result.expiresAt),
          pendingRecovery,
        };
      },
      success(next) {
        if (!currentExpiry(next.expiresAt)) {
          rejectRead();
          return;
        }
        publishReady(
          visit,
          Object.freeze({
            kind: "ready",
            activeAssignment: next.activeAssignment,
            offers: next.offers,
            expiresAt: next.expiresAt,
            refreshing: false,
            actingOfferId: null,
            pendingRecovery: next.pendingRecovery,
            actionFeedback: feedback,
            actionError: null,
          }),
        );
      },
      failure: rejectRead,
      timeoutReached: rejectRead,
    });
  }

  function executeAction(targetOfferId: string | null, requestedKind: "accept" | "decline" | "recover") {
    const visit = lifetime.capture();
    const prior = getSnapshot();
    if (!visit || prior.kind !== "ready" || prior.actingOfferId !== null || lifetime.busy()) return;
    if (requestedKind !== "recover" && prior.activeAssignment !== null) return;
    if (requestedKind === "recover" && prior.pendingRecovery === null) return;
    if (requestedKind !== "recover" && targetOfferId === null) return;
    const busyOfferId = requestedKind === "recover" ? prior.pendingRecovery!.offerId : targetOfferId!;
    let persistedAttempt: PendingDispatchAttempt | null = prior.pendingRecovery;

    void lifetime.run(visit, {
      timeout: 20_000,
      start() {
        publishReady(visit, Object.freeze({ ...prior, actingOfferId: busyOfferId, actionFeedback: null, actionError: null }));
      },
      async task(signal): Promise<ActionOutcome> {
        return withJournal(signal, async generation => {
          const existing = generation.attempt;
          let attempt: PendingDispatchAttempt;

          if (requestedKind === "recover") {
            if (!existing) return Object.freeze({ kind: "none" } as const);
            attempt = existing;
          } else if (existing !== null) {
            if (existing.offerId !== targetOfferId || existing.kind !== requestedKind) {
              persistedAttempt = existing;
              return Object.freeze({ kind: "blocked", pendingRecovery: existing } as const);
            }
            // Reuse the exact persisted identity even if the offer has since expired
            // or disappeared from open_dispatch_offers; DSH settles replay authoritatively.
            attempt = existing;
          } else {
            const target = prior.offers.find(o => o.offerId === targetOfferId);
            if (!target) return Object.freeze({ kind: "missing", pendingRecovery: null } as const);
            const offerExpiry = Date.parse(target.expiresAt);
            if (!Number.isFinite(offerExpiry) || offerExpiry <= readNow()) {
              return Object.freeze({ kind: "expired", offerId: target.offerId, pendingRecovery: null } as const);
            }
            attempt = await deriveDispatchAttempt(recoveryPort, expected.actorId, target.offerId, requestedKind);
            await generation.replace(attempt);
          }

          persistedAttempt = attempt;

          try {
            if (attempt.kind === "accept") {
              const res = await client.acceptOffer(expected, attempt.offerId, attempt.assignmentId!, attempt.operationId, signal);
              if (!currentExpiry(res.expiresAt)) throw new DshPublicError(502, "INVALID_DISPATCH_ACCEPT_RECEIPT");
              await generation.replace(null);
              persistedAttempt = null;
              return Object.freeze({
                kind: "settled",
                offerId: attempt.offerId,
                expiresAt: res.expiresAt,
                feedback: "تم قبول العرض وإسناد المهمة بنجاح.",
              } as const);
            }
            const res = await client.declineOffer(expected, attempt.offerId, attempt.operationId, signal);
            if (!currentExpiry(res.expiresAt)) throw new DshPublicError(502, "INVALID_DISPATCH_DECLINE_RECEIPT");
            await generation.replace(null);
            persistedAttempt = null;
            return Object.freeze({
              kind: "settled",
              offerId: attempt.offerId,
              expiresAt: res.expiresAt,
              feedback: "تم رفض العرض.",
            } as const);
          } catch (error) {
            const definitive =
              error instanceof DshPublicError && (error.status === 400 || error.status === 403 || error.status === 409);
            if (definitive) {
              await generation.replace(null);
              persistedAttempt = null;
              return Object.freeze({
                kind: "rejected",
                offerId: attempt.offerId,
                conflict: error.status === 409,
              } as const);
            }
            throw error;
          }
        });
      },
      success(outcome) {
        if (outcome.kind === "none" || outcome.kind === "missing") {
          publishReady(
            visit,
            Object.freeze({
              ...prior,
              actingOfferId: null,
              pendingRecovery: outcome.kind === "missing" ? outcome.pendingRecovery : null,
            }),
          );
          return;
        }
        if (outcome.kind === "expired") {
          publishReady(
            visit,
            Object.freeze({
              ...prior,
              offers: prior.offers.filter(o => o.offerId !== outcome.offerId),
              actingOfferId: null,
              pendingRecovery: outcome.pendingRecovery,
              actionFeedback: null,
              actionError: "انتهت صلاحية هذا العرض ولم يعد قابلًا للتنفيذ.",
            }),
          );
          return;
        }
        if (outcome.kind === "blocked") {
          publishReady(
            visit,
            Object.freeze({
              ...prior,
              actingOfferId: null,
              pendingRecovery: outcome.pendingRecovery,
              actionFeedback: null,
              actionError: "توجد عملية إسناد معلقة بنتيجة غير مؤكدة. يجب التحقق منها واستكمالها أولًا قبل بدء عملية أخرى.",
            }),
          );
          return;
        }
        if (outcome.kind === "rejected") {
          publishReady(
            visit,
            Object.freeze({
              ...prior,
              offers: outcome.conflict ? prior.offers.filter(o => o.offerId !== outcome.offerId) : prior.offers,
              actingOfferId: null,
              pendingRecovery: null,
              actionFeedback: null,
              actionError: outcome.conflict
                ? "لم يعد هذا العرض متاحًا (انتهت صلاحيته أو أُسند لكابتن آخر)."
                : "تعذر تنفيذ العملية حاليًا. حاول مرة أخرى.",
            }),
          );
          return;
        }
        publishReady(
          visit,
          Object.freeze({
            kind: "ready",
            activeAssignment: prior.activeAssignment,
            offers: prior.offers.filter(o => o.offerId !== outcome.offerId),
            expiresAt: Math.min(prior.expiresAt, outcome.expiresAt),
            refreshing: false,
            actingOfferId: null,
            pendingRecovery: null,
            actionFeedback: outcome.feedback,
            actionError: null,
          }),
        );
      },
      failure() {
        publishReady(
          visit,
          Object.freeze({
            ...prior,
            actingOfferId: null,
            pendingRecovery: persistedAttempt,
            actionFeedback: null,
            actionError: "تعذر تأكيد نتيجة العملية لدى الخادم. أعد المحاولة لاستكمال التحقق بنفس الهوية.",
          }),
        );
      },
      timeoutReached() {
        publishReady(
          visit,
          Object.freeze({
            ...prior,
            actingOfferId: null,
            pendingRecovery: persistedAttempt,
            actionFeedback: null,
            actionError: "انتهت مهلة الاتصال بالخادم. استكمل التحقق من العملية المعلقة للتأكد من النتيجة.",
          }),
        );
      },
    });
  }

  return {
    getSnapshot,
    getServerSnapshot: () => checking,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    focus: lifetime.focus,
    refresh() {
      const visit = lifetime.capture();
      if (visit) void load(visit);
    },
    accept(offerId: string) {
      executeAction(offerId, "accept");
    },
    decline(offerId: string) {
      executeAction(offerId, "decline");
    },
    recover() {
      executeAction(null, "recover");
    },
  };
}
