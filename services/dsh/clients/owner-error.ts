export class DshPublicError extends Error {
  readonly status: number;
  readonly code: string;
  /** Present only on an admitted, settled browser owner refusal. */
  declare readonly settledExpiresAt?: number;

  constructor(status: number, code: string, settledExpiresAt?: number) {
    super(code);
    this.name = "DshPublicError";
    this.status = status;
    this.code = code;
    if (settledExpiresAt !== undefined) Object.defineProperty(this, "settledExpiresAt", { value: settledExpiresAt });
  }
}
