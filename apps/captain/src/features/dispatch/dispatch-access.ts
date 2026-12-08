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
  parseAcceptDispatchOfferReceipt,
  parseCaptainActiveAssignmentView,
  parseCaptainDispatchOfferList,
  parseDeclineDispatchOfferReceipt,
  settleDshOwnerRefusal,
} from "@bthwani/dsh";
import { captureJsonRecord } from "@bthwani/http-json";
import { withLockedRecoveryGeneration } from "@bthwani/recovery-lock";
import { createCaptainAccessLifetime } from "../access/access-lifetime.ts";

type Receipt<T> = Readonly<{ value: T; expiresAt: number }>;

export type CaptainDispatchClient = Readonly<{
  getActiveAssignment: (expected: CaptainStanding, signal: AbortSignal) => Promise<Receipt<CaptainActiveAssignmentView>>;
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

export type PendingDispatchAttempt = Readonly<
  { actorId: string; offerId: string; operationId: string } &
    ({ kind: "accept"; assignmentId: string } | { kind: "decline"; assignmentId: null })
>;

type Ready = Readonly<{
  kind: "ready";
  activeAssignment: CaptainActiveAssignment | null;
  offers: readonly CaptainDispatchOffer[];
  expiresAt: number;
  pendingRecovery: PendingDispatchAttempt | null;
  actionFeedback: string | null;
  actionError: string | null;
}>;

export type CaptainDispatchView = Ready | Readonly<{ kind: "checking" }> | Readonly<{ kind: "unavailable" }>;

type Generation = Readonly<{
  attempt: PendingDispatchAttempt | null;
  confirm: () => Promise<void>;
  replace: (next: PendingDispatchAttempt | null) => Promise<void>;
}>;
type AssignmentRead = Readonly<{ assignment: CaptainActiveAssignment | null; expiresAt: number }>;
type Message = Readonly<{ feedback?: string; error?: string }>;
type Command = Readonly<{ kind: "accept" | "decline"; offerId: string }> | Readonly<{ kind: "recover"; attempt: PendingDispatchAttempt }>;

const checking = Object.freeze({ kind: "checking" } as const);
const unavailable = Object.freeze({ kind: "unavailable" } as const);
const noOffers: readonly CaptainDispatchOffer[] = Object.freeze([]);
const acceptedMessage = "تم التحقق من إسناد مهمة التوصيل.";
const unknownMessage = "لم تتأكد نتيجة العملية. استكمل التحقق من العملية الأصلية قبل أي عرض آخر.";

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
  const hash = await sha256Hex(port, ["bthwani:captain-dispatch:v1", kind, actorId, offerId].join(":"));
  const token = hash.slice(0, 40);
  return kind === "accept"
    ? Object.freeze({ actorId, offerId, kind, operationId: `op-acc-${token}`, assignmentId: `assign-${token}` })
    : Object.freeze({ actorId, offerId, kind, operationId: `op-dec-${token}`, assignmentId: null });
}

function parsePendingAttempt(raw: string | null, expectedActorId: string): PendingDispatchAttempt | null {
  if (raw === null) return null;
  const invalid = () => new DispatchRecoveryError("DISPATCH_RECOVERY_JOURNAL_INVALID");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw invalid();
  }
  const fields = captureJsonRecord(parsed, ["actorId", "offerId", "kind", "operationId", "assignmentId"]);
  if (
    !fields ||
    fields.actorId !== expectedActorId ||
    !isDshOperationId(fields.offerId) ||
    !isDshOperationId(fields.operationId)
  ) throw invalid();
  const common = { actorId: expectedActorId, offerId: fields.offerId, operationId: fields.operationId };
  if (fields.kind === "accept" && isDshOperationId(fields.assignmentId)) {
    return Object.freeze({ ...common, kind: "accept", assignmentId: fields.assignmentId });
  }
  if (fields.kind === "decline" && fields.assignmentId === null) {
    return Object.freeze({ ...common, kind: "decline", assignmentId: null });
  }
  throw invalid();
}

function sameAttempt(a: PendingDispatchAttempt | null, b: PendingDispatchAttempt): boolean {
  return a !== null && a.actorId === b.actorId && a.offerId === b.offerId && a.kind === b.kind &&
    a.operationId === b.operationId && a.assignmentId === b.assignmentId;
}

function matchesAssignment(attempt: PendingDispatchAttempt | null, assignment: CaptainActiveAssignment | null): boolean {
  return attempt?.kind === "accept" && assignment !== null &&
    assignment.assignmentId === attempt.assignmentId && assignment.offerId === attempt.offerId;
}

/** One presentation and recovery lifetime. Only DSH reads can publish a
 * current assignment or offers; a command receipt is not an assignment view.
 * All same-actor observations and commands share the durable journal lock.
 * Other devices remain subject to DSH's atomic command authority. */
export function createCaptainDispatchAccess(
  standing: CaptainStanding,
  client: CaptainDispatchClient,
  now: (() => number) | undefined,
  recovery: CaptainDispatchRecoveryPort,
) {
  const expected = Object.freeze(captainStandingFrom(standing, standing.actorId));
  const readNow = now ?? Date.now;
  let snapshot: CaptainDispatchView = checking;
  const listeners = new Set<() => void>();
  const lifetime = createCaptainAccessLifetime(
    () => publish(checking),
    visit => { void load(visit); },
    visit => { void load(visit); },
    readNow,
  );

  function publish(next: CaptainDispatchView) {
    if (snapshot === next) return;
    snapshot = next;
    for (const notify of listeners) notify();
  }

  function currentExpiry(at: number): boolean {
    return Number.isSafeInteger(at) && lifetime.isLive(at);
  }

  function getSnapshot(): CaptainDispatchView {
    return !lifetime.visible() || (snapshot.kind === "ready" && !currentExpiry(snapshot.expiresAt)) ? checking : snapshot;
  }

  function rejectRead() {
    lifetime.clearExpiry();
    publish(unavailable);
  }

  function publishReady(visit: object, next: Ready) {
    if (!currentExpiry(next.expiresAt)) {
      rejectRead();
      return;
    }
    lifetime.scheduleExpiry(visit, next.expiresAt, () => {
      if (snapshot !== next) return;
      publish(checking);
      void load(visit);
    });
    publish(next);
  }

  async function withJournal<R>(signal: AbortSignal, action: (generation: Generation) => Promise<R>): Promise<R> {
    const key = await deriveJournalKey(recovery, expected.actorId);
    const check = () => signal.throwIfAborted();
    check();
    return recovery.lock(
      key,
      () =>
        withLockedRecoveryGeneration<PendingDispatchAttempt, R>(
          {
            read: () => recovery.read(key),
            write: raw => recovery.write(key, raw),
            capture: raw => parsePendingAttempt(raw, expected.actorId),
            encode: value => JSON.stringify(value),
            check,
            changed: () => new DispatchRecoveryError("DISPATCH_RECOVERY_CHANGED"),
            unconfirmed: () => new DispatchRecoveryError("DISPATCH_RECOVERY_UNCONFIRMED"),
          },
          async generation => {
            const saved = generation.attempt;
            if (saved && !sameAttempt(saved, await deriveDispatchAttempt(recovery, expected.actorId, saved.offerId, saved.kind))) {
              throw new DispatchRecoveryError("DISPATCH_RECOVERY_IDENTITY_INVALID");
            }
            check();
            return action(generation);
          },
        ),
      signal,
    );
  }

  async function readAssignment(signal: AbortSignal): Promise<AssignmentRead> {
    const result = await client.getActiveAssignment(expected, signal);
    signal.throwIfAborted();
    const value = parseCaptainActiveAssignmentView(result.value, expected.actorId);
    if (!currentExpiry(result.expiresAt)) throw new DshPublicError(502, "INVALID_CAPTAIN_ACTIVE_ASSIGNMENT");
    return { assignment: value.assignment, expiresAt: result.expiresAt };
  }

  function ready(
    assignment: CaptainActiveAssignment | null,
    offers: readonly CaptainDispatchOffer[],
    expiresAt: number,
    pendingRecovery: PendingDispatchAttempt | null,
    message: Message,
  ): Ready {
    return Object.freeze({
      kind: "ready",
      activeAssignment: assignment,
      offers: assignment || pendingRecovery ? noOffers : offers,
      expiresAt,
      pendingRecovery,
      actionFeedback: message.feedback ?? null,
      actionError: message.error ?? null,
    });
  }

  async function readProjection(
    generation: Generation,
    signal: AbortSignal,
    observed?: AssignmentRead,
    message: Message = {},
  ): Promise<Ready> {
    const first = observed ?? await readAssignment(signal);
    let pending = generation.attempt;
    if (matchesAssignment(pending, first.assignment)) {
      await generation.replace(null);
      pending = null;
      message = { feedback: acceptedMessage };
    }
    if (first.assignment || pending) return ready(first.assignment, noOffers, first.expiresAt, pending, message);

    const result = await client.listOffers(expected, signal);
    signal.throwIfAborted();
    const list = parseCaptainDispatchOfferList(result.value, expected.actorId);
    if (!currentExpiry(result.expiresAt)) throw new DshPublicError(502, "INVALID_DISPATCH_OFFER_LIST");
    // These are separate owner reads, not one transactional snapshot. Recheck
    // assignment after the offer read before publishing idle presentation.
    const confirmed = await readAssignment(signal);
    const ownerExpiry = Math.min(first.expiresAt, result.expiresAt, confirmed.expiresAt);
    if (confirmed.assignment) return ready(confirmed.assignment, noOffers, ownerExpiry, null, message);
    const offers = Object.freeze(list.items.filter(offer => currentExpiry(Date.parse(offer.expiresAt))));
    const expiresAt = Math.min(ownerExpiry, ...offers.map(offer => Date.parse(offer.expiresAt)));
    return ready(null, offers, expiresAt, null, message);
  }

  async function performCommand(command: Command, generation: Generation, signal: AbortSignal): Promise<Ready> {
    const observed = await readAssignment(signal);
    const saved = generation.attempt;
    if (matchesAssignment(saved, observed.assignment)) return readProjection(generation, signal, observed);

    let attempt: PendingDispatchAttempt;
    let admittedUntil = observed.expiresAt;
    if (command.kind === "recover") {
      if (!saved || !sameAttempt(saved, command.attempt)) return readProjection(generation, signal, observed);
      attempt = saved;
    } else {
      if (saved || observed.assignment) return readProjection(generation, signal, observed);
      const fresh = await readProjection(generation, signal, observed);
      const offer = fresh.offers.find(item => item.offerId === command.offerId);
      if (!offer || fresh.activeAssignment || fresh.pendingRecovery || !currentExpiry(fresh.expiresAt)) return fresh;
      admittedUntil = fresh.expiresAt;
      attempt = await deriveDispatchAttempt(recovery, expected.actorId, offer.offerId, command.kind);
      if (!currentExpiry(admittedUntil)) return readProjection(generation, signal);
      await generation.replace(attempt);
    }

    await generation.confirm();
    signal.throwIfAborted();
    if (!currentExpiry(admittedUntil)) {
      // A fresh identity has not been dispatched; a recovery identity may have.
      if (command.kind !== "recover") await generation.replace(null);
      return readProjection(generation, signal);
    }

    let outcome: "assigned" | "replayed" | "declined" | "unknown" = "unknown";
    let error: unknown;
    try {
      if (attempt.kind === "accept") {
        const result = await client.acceptOffer(expected, attempt.offerId, attempt.assignmentId, attempt.operationId, signal);
        signal.throwIfAborted();
        if (!currentExpiry(result.expiresAt)) throw new DshPublicError(502, "INVALID_DISPATCH_ACCEPT_RECEIPT");
        const receipt = parseAcceptDispatchOfferReceipt(result.value, expected.actorId, attempt.offerId, attempt.assignmentId);
        outcome = receipt.state === "ASSIGNED" ? "assigned" : "replayed";
      } else {
        const result = await client.declineOffer(expected, attempt.offerId, attempt.operationId, signal);
        signal.throwIfAborted();
        if (!currentExpiry(result.expiresAt)) throw new DshPublicError(502, "INVALID_DISPATCH_DECLINE_RECEIPT");
        parseDeclineDispatchOfferReceipt(result.value, expected.actorId, attempt.offerId);
        outcome = "declined";
      }
    } catch (failure) {
      signal.throwIfAborted();
      error = failure;
    }

    // Never republish the pre-command view. If this read fails, the journal
    // survives and the lifetime withdraws presentation until a verified read.
    const after = await readAssignment(signal);
    if (matchesAssignment(attempt, after.assignment)) return readProjection(generation, signal, after);

    if (outcome === "replayed" || outcome === "declined") {
      await generation.replace(null);
      return readProjection(generation, signal, after, {
        feedback: outcome === "declined" ? "تم التحقق من رفض العرض." : "تم التحقق من نتيجة عملية الإسناد الأصلية.",
      });
    }
    // Only the exact owner wire conflict, followed by current actor readback,
    // settles a refusal. A local error or revoked session is not that proof.
    const refusal = settleDshOwnerRefusal(error, after.expiresAt);
    if (refusal?.status === 409 && refusal.code === "DISPATCH_CONFLICT" && currentExpiry(refusal.settledExpiresAt ?? NaN)) {
      await generation.replace(null);
      return readProjection(generation, signal, after, { error: "رفض المالك العملية لتغير حالة العرض أو الإسناد." });
    }
    // A fresh ASSIGNED receipt without matching readback is not a verified
    // active mission. Preserve the exact identity, including for replay.
    return readProjection(generation, signal, after, { error: unknownMessage });
  }

  function run(visit: object, command?: Command) {
    return lifetime.run(visit, {
      timeout: 20_000,
      start() {
        lifetime.clearExpiry();
        publish(checking);
      },
      task: signal => withJournal(signal, generation =>
        command ? performCommand(command, generation, signal) : readProjection(generation, signal)),
      success: next => publishReady(visit, next),
      failure: rejectRead,
      timeoutReached: rejectRead,
    });
  }

  function load(visit: object) {
    return run(visit);
  }

  function executeAction(kind: "accept" | "decline" | "recover", offerId?: string) {
    const visit = lifetime.capture();
    const prior = getSnapshot();
    if (!visit || lifetime.busy() || prior.kind !== "ready") return;
    if (kind === "recover") {
      if (prior.pendingRecovery) void run(visit, { kind, attempt: prior.pendingRecovery });
      return;
    }
    if (prior.activeAssignment || prior.pendingRecovery || !offerId || !prior.offers.some(offer => offer.offerId === offerId)) return;
    void run(visit, { kind, offerId });
  }

  return {
    getSnapshot,
    getServerSnapshot: () => checking,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    focus: lifetime.focus,
    refresh() {
      const visit = lifetime.capture();
      if (visit) void load(visit);
    },
    accept(offerId: string) { executeAction("accept", offerId); },
    decline(offerId: string) { executeAction("decline", offerId); },
    recover() { executeAction("recover"); },
  };
}
