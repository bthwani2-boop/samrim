export class DshPublicError extends Error {
  readonly status: number;
  readonly code: string;
  /** Present only on an admitted, settled owner refusal. */
  readonly settledExpiresAt?: number;

  constructor(status: number, code: string, settledExpiresAt?: number) {
    super(code);
    this.name = "DshPublicError";
    this.status = status;
    this.code = code;
    // Node/TypeScript and Expo's Babel transform can emit optional class
    // fields differently. The owner contract is independent of that emission:
    // no own field for an unsettled refusal; immutable evidence otherwise.
    if (settledExpiresAt === undefined) {
      Reflect.deleteProperty(this, "settledExpiresAt");
    } else {
      Object.defineProperty(this, "settledExpiresAt", {
        value: settledExpiresAt, writable: false, configurable: false, enumerable: false,
      });
    }
  }
}

// Preserve the exact response admitted by the owner wire contract. Local
// input or context failures may use the same public code but are not receipts.
type WireRefusal = Readonly<{ status: number; code: string; expiresAt?: number }>;
const ownerRefusals = new WeakMap<DshPublicError, WireRefusal>();

export function wireDshOwnerRefusal(status: number, code: string): DshPublicError {
  const error = new DshPublicError(status, code);
  ownerRefusals.set(error, { status, code });
  return error;
}

export function settleDshOwnerRefusal(error: unknown, expiresAt: number): DshPublicError | undefined {
  const refusal = error instanceof DshPublicError ? ownerRefusals.get(error) : undefined;
  if (!refusal || ![400, 401, 403, 404, 409].includes(refusal.status) ||
    !Number.isSafeInteger(expiresAt) || expiresAt <= 0) return undefined;
  const bound = Math.min(expiresAt, refusal.expiresAt ?? Infinity);
  const settled = new DshPublicError(refusal.status, refusal.code, bound);
  ownerRefusals.set(settled, { status: refusal.status, code: refusal.code, expiresAt: bound });
  return settled;
}
