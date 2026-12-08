import {
  type AcceptDispatchOfferReceipt,
  type CaptainDispatchOffer,
  type CaptainDispatchOfferList,
  type CaptainStanding,
  captainStandingFrom,
  type DeclineDispatchOfferReceipt,
  DshPublicError,
  parseCaptainDispatchOfferList,
} from "@bthwani/dsh";
import { createCaptainAccessLifetime } from "../access/access-lifetime.ts";

type Receipt<T> = Readonly<{ value: T; expiresAt: number }>;

export type CaptainDispatchClient = Readonly<{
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

type Ready = Readonly<{
  kind: "ready";
  offers: readonly CaptainDispatchOffer[];
  expiresAt: number;
  refreshing: boolean;
  actingOfferId: string | null;
  actionFeedback: string | null;
  actionError: string | null;
}>;

export type CaptainDispatchView = Ready | Readonly<{ kind: "checking" }> | Readonly<{ kind: "unavailable" }>;

const checking: CaptainDispatchView = Object.freeze({ kind: "checking" } as const);

function randomOperationId(prefix: string): string {
  const bytes = new Uint8Array(8);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
  return `${prefix}-${hex}`;
}

/** One verified presentation lifetime for Captain dispatch offers. Never retains
 * offers across visits, expiry, or denial; DSH remains the sole dispatch authority. */
export function createCaptainDispatchAccess(standing: CaptainStanding, client: CaptainDispatchClient, now?: () => number) {
  const expected = Object.freeze(captainStandingFrom(standing, standing.actorId));
  const readNow = now ?? Date.now;
  let snapshot: CaptainDispatchView = checking;
  const listeners = new Set<() => void>();
  const pendingAttempts = new Map<string, Readonly<{ operationId: string; assignmentId: string }>>();
  const lifetime = createCaptainAccessLifetime(
    () => {
      pendingAttempts.clear();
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
        const result = await client.listOffers(expected, signal);
        signal.throwIfAborted();
        const parsed = parseCaptainDispatchOfferList(result.value, expected.actorId);
        if (!currentExpiry(result.expiresAt)) throw new DshPublicError(502, "INVALID_DISPATCH_OFFER_LIST");
        return { offers: parsed.items, expiresAt: result.expiresAt };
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
            offers: next.offers,
            expiresAt: next.expiresAt,
            refreshing: false,
            actingOfferId: null,
            actionFeedback: feedback,
            actionError: null,
          }),
        );
      },
      failure: rejectRead,
      timeoutReached: rejectRead,
    });
  }

  function act(offerId: string, kind: "accept" | "decline") {
    const visit = lifetime.capture();
    const prior = getSnapshot();
    if (!visit || prior.kind !== "ready" || prior.actingOfferId !== null || lifetime.busy()) return;
    const target = prior.offers.find(o => o.offerId === offerId);
    if (!target) return;
    const offerExpiry = Date.parse(target.expiresAt);
    if (!Number.isFinite(offerExpiry) || offerExpiry <= readNow()) {
      pendingAttempts.delete(`${kind}:${offerId}`);
      publishReady(
        visit,
        Object.freeze({
          ...prior,
          offers: prior.offers.filter(o => o.offerId !== offerId),
          actingOfferId: null,
          actionFeedback: null,
          actionError: "انتهت صلاحية هذا العرض ولم يعد قابلًا للتنفيذ.",
        }),
      );
      return;
    }
    const attemptKey = `${kind}:${offerId}`;
    const attempt =
      pendingAttempts.get(attemptKey) ??
      Object.freeze({
        operationId: randomOperationId(kind === "accept" ? "op-acc" : "op-dec"),
        assignmentId: randomOperationId("assign"),
      });
    pendingAttempts.set(attemptKey, attempt);
    void lifetime.run(visit, {
      timeout: 20_000,
      start() {
        publishReady(visit, Object.freeze({ ...prior, actingOfferId: offerId, actionFeedback: null, actionError: null }));
      },
      async task(signal) {
        if (kind === "accept") {
          const res = await client.acceptOffer(expected, offerId, attempt.assignmentId, attempt.operationId, signal);
          if (!currentExpiry(res.expiresAt)) throw new DshPublicError(502, "INVALID_DISPATCH_ACCEPT_RECEIPT");
          return { expiresAt: res.expiresAt, feedback: "تم قبول العرض وإسناد المهمة بنجاح." };
        }
        const res = await client.declineOffer(expected, offerId, attempt.operationId, signal);
        if (!currentExpiry(res.expiresAt)) throw new DshPublicError(502, "INVALID_DISPATCH_DECLINE_RECEIPT");
        return { expiresAt: res.expiresAt, feedback: "تم رفض العرض." };
      },
      success(result) {
        pendingAttempts.delete(attemptKey);
        const remaining = prior.offers.filter(o => o.offerId !== offerId);
        publishReady(
          visit,
          Object.freeze({
            kind: "ready",
            offers: remaining,
            expiresAt: Math.min(prior.expiresAt, result.expiresAt),
            refreshing: false,
            actingOfferId: null,
            actionFeedback: result.feedback,
            actionError: null,
          }),
        );
      },
      failure(error) {
        const definitive = error instanceof DshPublicError && (error.status === 400 || error.status === 403 || error.status === 409);
        if (definitive) pendingAttempts.delete(attemptKey);
        const conflict = error instanceof DshPublicError && error.status === 409;
        publishReady(
          visit,
          Object.freeze({
            ...prior,
            actingOfferId: null,
            actionFeedback: null,
            actionError: conflict ? "لم يعد هذا العرض متاحًا (انتهت صلاحيته أو أُسند لكابتن آخر)." : "تعذر تنفيذ العملية حاليًا. حاول مرة أخرى.",
          }),
        );
      },
      timeoutReached() {
        publishReady(
          visit,
          Object.freeze({
            ...prior,
            actingOfferId: null,
            actionFeedback: null,
            actionError: "انتهت مهلة الاتصال بالخادم. حدّث العروض للتحقق من الحالة.",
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
      act(offerId, "accept");
    },
    decline(offerId: string) {
      act(offerId, "decline");
    },
  };
}
