import { type CustomerCartChange, DshCartError, isDefinitiveCustomerCartRejection, isPublicId, prepareCustomerCartChange } from "@bthwani/dsh";
import { parseJSONDocument } from "@bthwani/http-json";
import { isIdentityActorId } from "@bthwani/identity";
import { type MutationRecoveryPort, recoveryHash, withRecoveryJournal } from "../mutation-recovery/mutation-recovery.ts";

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
      exchange: (change: CustomerCartChange, dispatch: () => void) => Promise<T>, check = () => signal.throwIfAborted()): Promise<T> {
      const key = await keyFor(actor, store);
      signal.throwIfAborted();
      return withRecoveryJournal(port, key, signal, check, async journal => {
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
