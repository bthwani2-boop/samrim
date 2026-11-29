import { DshPublicError } from "@bthwani/dsh";
import type { VerifiedIdentitySession } from "@bthwani/identity";

type Admission = (signal: AbortSignal) => Promise<{ enabled: boolean; session: VerifiedIdentitySession | null }>;
export const addressInvalid = () => new DshPublicError(400, "INVALID_REQUEST");
export const addressDenied = () => new DshPublicError(401, "UNAUTHORIZED");
export const addressUnavailable = () => new DshPublicError(503, "OWNER_UNAVAILABLE");
export const addressUnknown = () => new DshPublicError(503, "OPERATION_RESULT_UNKNOWN");

export async function verifyAddressActor(admit: Admission, signal: AbortSignal, expected?: string) {
  signal.throwIfAborted();
  const state = await admit(signal);
  signal.throwIfAborted();
  if (!state.enabled) throw addressUnavailable();
  const session = state.session;
  if (session?.role !== "customer" || (expected !== undefined && session.actorId !== expected) ||
      !(Date.parse(session.sessionExpiresAt) > Date.now())) throw addressDenied();
  return session;
}

export function definitiveAddressRejection(cause: unknown): cause is DshPublicError {
  return cause instanceof DshPublicError && (
    (cause.status === 400 && cause.code === "INVALID_REQUEST") ||
    (cause.status === 404 && cause.code === "CITY_UNAVAILABLE") ||
    (cause.status === 409 && cause.code === "ADDRESS_VERSION_CONFLICT"));
}

// One lifetime across session verification, owner exchange and readback.
// Only an exact, currently authorized rejection can clear a dispatched write.
export async function runAddressOperation<T>(signal: AbortSignal, mutation: boolean,
  operation: (lifetime: AbortSignal, dispatch: () => void) => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const lifetime = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
  let dispatched = false;
  let interrupt: (() => void) | undefined;
  const stopped = new Promise<never>((_, reject) => {
    interrupt = () => reject(dispatched ? addressUnknown() : addressUnavailable());
    lifetime.addEventListener("abort", interrupt, { once: true });
  });
  try {
    const value = await Promise.race([operation(lifetime, () => {
      lifetime.throwIfAborted();
      dispatched = mutation;
    }), stopped]);
    lifetime.throwIfAborted();
    return value;
  } catch (cause) {
    if (dispatched && (lifetime.aborted || !definitiveAddressRejection(cause))) throw addressUnknown();
    if (cause instanceof DshPublicError) throw cause;
    signal.throwIfAborted();
    throw addressUnavailable();
  } finally {
    if (interrupt) lifetime.removeEventListener("abort", interrupt);
  }
}
