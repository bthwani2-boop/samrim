export class DshPublicError extends Error {
  readonly status: number;
  readonly code: string;
  /** Present only on an admitted, settled browser owner refusal. */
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
