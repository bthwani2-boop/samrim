import { type CustomerCartChange, DshCartError, isDefinitiveCustomerCartRejection, prepareCustomerCartChange } from "@bthwani/dsh";

type PendingAttempt = { readonly change: CustomerCartChange; sending: boolean };

// DSH binds the operation identity to its payload. Keep one immutable
// dispatch snapshot per verified Customer and Store across app screens.
const pendingAttempts = new Map<string, PendingAttempt>();

function scopeKey(actorId: string, storeId: string): string {
  return JSON.stringify([actorId, storeId]);
}

function matchesChange(original: CustomerCartChange, proposed: CustomerCartChange): boolean {
  return original.operationId === proposed.operationId &&
    original.expectedVersion === proposed.expectedVersion &&
    original.lines.length === proposed.lines.length &&
    original.lines.every((line, index) => {
      const other = proposed.lines[index];
      return other !== undefined && line.offerId === other.offerId && line.quantity === other.quantity;
    });
}

export function pendingCartChange(actorId: string, storeId: string): CustomerCartChange | undefined {
  return pendingAttempts.get(scopeKey(actorId, storeId))?.change;
}

export async function withPendingCartChange<T>(
  actorId: string,
  storeId: string,
  change: CustomerCartChange,
  send: (change: CustomerCartChange, dispatch: () => void) => Promise<T>,
): Promise<T> {
  const key = scopeKey(actorId, storeId);
  const retained = pendingAttempts.get(key);
  const conflict = () => new DshCartError(409, "CART_PENDING_RECONCILIATION");
  if (retained?.sending) throw conflict();
  let admitted: CustomerCartChange;
  try {
    admitted = prepareCustomerCartChange(change);
  } catch (error) {
    if (retained) throw conflict();
    throw error;
  }
  if (retained && !matchesChange(retained.change, admitted)) throw conflict();

  const attempt = retained ?? { change: admitted, sending: false };
  pendingAttempts.set(key, attempt);
  attempt.sending = true;

  let dispatched = false;
  let active = true;
  try {
    const result = await send(attempt.change, () => {
      if (!active || dispatched) throw new DshCartError(503, "OPERATION_RESULT_UNKNOWN");
      dispatched = true;
    });
    if (!dispatched) throw new DshCartError(503, "OWNER_UNAVAILABLE");
    pendingAttempts.delete(key);
    return result;
  } catch (error) {
    // Preparation failure cannot create uncertainty, or clear an earlier
    // uncertain dispatch. Only an admitted owner rejection resolves a send.
    if ((!retained && !dispatched) || (dispatched && isDefinitiveCustomerCartRejection(error))) {
      pendingAttempts.delete(key);
    }
    throw error;
  } finally {
    active = false;
    attempt.sending = false;
  }
}

export type CartDisplayScope = Readonly<{
  admitExpiry: (expiresAt: number) => boolean;
  isCurrent: () => boolean;
}>;

// Each foreground entry owns its reads and their earliest verified deadline.
// Conceal and cancel before re-entering; a detached receipt cannot renew a
// successor. The UI supplies native visibility and its existing cleanup.
export function createCartDisplayLifetime(visible: () => boolean, start: (scope: CartDisplayScope) => () => void) {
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
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cleanup: (() => void) | undefined;
    const entry = { stop: () => { clearTimeout(timer); cleanup?.(); } };
    current = entry;
    function isCurrent() {
      return current === entry && !disposed && visible() && Date.now() < limit;
    }
    function schedule() {
      if (current !== entry) return;
      const remaining = limit - Date.now();
      if (remaining <= 0) { hide(); sync(); }
      else timer = setTimeout(schedule, Math.min(2_147_483_647, remaining));
    }
    function admitExpiry(expiresAt: number) {
      if (current !== entry || disposed) return false;
      if (!visible()) { hide(); return false; }
      if (!Number.isFinite(expiresAt)) { hide(); return false; }
      limit = Math.min(limit, expiresAt);
      clearTimeout(timer);
      // Even a receipt expiring between transport and presentation must not
      // appear. Let the expiry callback perform the next foreground read.
      if (limit <= Date.now()) {
        timer = setTimeout(schedule, 0);
        return false;
      }
      schedule();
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
