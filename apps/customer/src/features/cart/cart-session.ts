import { type CustomerCartChange, DshCartError, isDefinitiveCustomerCartRejection, isPublicId, prepareCustomerCartChange } from "@bthwani/dsh";
import { parseJSONDocument } from "@bthwani/http-json";
import { createIdentityExpiryClock, isIdentityActorId } from "@bthwani/identity";
import { type CancelEvidenceExpiry, scheduleCustomerEvidenceExpiry } from "../access/presentation-expiry.ts";
import { type MutationRecoveryPort, recoveryHash, withRecoveryJournal } from "../mutation-recovery/recovery-core.ts";

const unavailable = () => new DshCartError(503, "OWNER_UNAVAILABLE");
const pendingConflict = () => new DshCartError(409, "CART_PENDING_RECONCILIATION");

// Store only the owner command needed for exact replay, not a copy of the
// cart, product descriptions, prices, personal data or session credentials.
function readAttempt(raw: string | null): CustomerCartChange | undefined {
  if (raw === null) return undefined;
  if (raw.length > 4096) throw unavailable();
  try {
    const command = prepareCustomerCartChange(parseJSONDocument(raw, "integer"));
    if (JSON.stringify(command) !== raw) throw unavailable();
    return command;
  } catch { throw unavailable(); }
}

export function createCartRecovery(port: MutationRecoveryPort) {
  async function keyFor(actor: string, store: string) {
    if (!isIdentityActorId(actor) || !isPublicId(store)) throw unavailable();
    return `bthwani.customer.cart-attempt.v1.${await recoveryHash(port, JSON.stringify([actor, store]))}`;
  }

  async function read<T>(actor: string, store: string, signal: AbortSignal,
    exchange: (pending: CustomerCartChange | undefined) => Promise<T>) {
    const key = await keyFor(actor, store);
    signal.throwIfAborted();
    return withRecoveryJournal(port, key, signal, () => signal.throwIfAborted(), async journal => {
      const pending = readAttempt(journal.original);
      const value = await exchange(pending);
      signal.throwIfAborted();
      return value;
    }, unavailable);
  }

  // Capture once at the initiating boundary, before Identity admission,
  // hashing or lock acquisition. A malformed submission remains a refusal
  // and cannot displace an existing retained command.
  function prepareSend(change: CustomerCartChange) {
    let submission: { command: CustomerCartChange } | { error: unknown };
    try { submission = { command: prepareCustomerCartChange(change) }; }
    catch (error) { submission = { error }; }

    return async function send<T>(actor: string, store: string, signal: AbortSignal,
      exchange: (change: CustomerCartChange, dispatch: () => void) => Promise<T>): Promise<T> {
      const key = await keyFor(actor, store);
      signal.throwIfAborted();
      return withRecoveryJournal(port, key, signal, () => signal.throwIfAborted(), async journal => {
        const original = journal.original;
        const retained = readAttempt(original);
        if ("error" in submission) {
          if (retained) throw pendingConflict();
          throw submission.error;
        }
        const admitted = submission.command;
        const raw = JSON.stringify(admitted);
        if (retained && raw !== original) throw pendingConflict();

        if (!retained) await journal.replace(raw);

        let dispatched = false;
        let active = true;
        try {
          const result = await exchange(retained ?? admitted, () => {
            signal.throwIfAborted();
            if (!active || dispatched) throw new DshCartError(503, "OPERATION_RESULT_UNKNOWN");
            dispatched = true;
          });
          signal.throwIfAborted();
          if (!dispatched) throw unavailable();
          await journal.replace(null);
          return result;
        } catch (error) {
          // A first command refused before dispatch can be retired. A retained
          // command survives preflight failure; only an admitted exact owner
          // rejection or receipt resolves it. A rejection does not claim that
          // an earlier uncertain dispatch never committed.
          if (!signal.aborted && ((!retained && !dispatched) ||
            (dispatched && isDefinitiveCustomerCartRejection(error)))) await journal.replace(null);
          throw error;
        } finally { active = false; }
      }, unavailable);
    };
  }
  return { read, prepareSend };
}

export type CartDisplayScope = Readonly<{
  admitExpiry: (expiresAt: number) => boolean;
  isCurrent: () => boolean;
}>;

// Each foreground entry owns its reads and their earliest verified deadline.
// Conceal and cancel before re-entering; a detached receipt cannot renew a
// successor. The UI supplies native visibility and its existing cleanup.
export function createCartDisplayLifetime(visible: () => boolean, start: (scope: CartDisplayScope) => () => void) {
  const now = createIdentityExpiryClock();
  let current: { stop: () => void } | null = null;
  let disposed = false;

  function hide() {
    const previous = current;
    current = null;
    previous?.stop();
  }
  function sync() {
    if (disposed || !visible()) { hide(); return; }
    if (current) return;
    let limit = Infinity;
    let cancelExpiry: CancelEvidenceExpiry | undefined;
    let cleanup: (() => void) | undefined;
    const entry = { stop: () => { cancelExpiry?.(); cleanup?.(); } };
    current = entry;
    function isCurrent() {
      return current === entry && !disposed && visible() && now() < limit;
    }
    function admitExpiry(expiresAt: number) {
      if (current !== entry || disposed) return false;
      if (!visible()) { hide(); return false; }
      if (!Number.isFinite(expiresAt)) { hide(); return false; }
      limit = Math.min(limit, expiresAt);
      cancelExpiry?.();
      cancelExpiry = scheduleCustomerEvidenceExpiry(now, limit, () => {
        if (current === entry) { hide(); sync(); }
      });
      return isCurrent();
    }
    cleanup = start({ admitExpiry, isCurrent });
    if (current !== entry) cleanup();
  }
  return {
    sync,
    hide,
    dispose() { disposed = true; hide(); },
  };
}
