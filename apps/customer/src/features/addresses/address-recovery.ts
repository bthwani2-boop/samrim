import { type CustomerAddress, type CustomerAddressChange, type CustomerAddressResult, DshPublicError, isCustomerAddressId, matchesCustomerAddressChange, normalizeCustomerAddressChange } from "@bthwani/dsh";
import { parseJSONDocument } from "@bthwani/http-json";
import { isIdentityActorId } from "@bthwani/identity";
import { type MutationRecoveryPort, recoveryHash, runMutationRecovery } from "../mutation-recovery/recovery-core.ts";
import { definitiveAddressRejection } from "./address-session.ts";

type Attempt = Readonly<{ id: string; expectedVersion: number; nonce: string; fingerprint: string }>;
type Scope = Readonly<Pick<Attempt, "id" | "expectedVersion">>;
type Readback = { kind: "found"; address: CustomerAddress; expiresAt: number } | { kind: "missing"; expiresAt: number };
type Owner = {
  read: (actor: string, id: string, signal: AbortSignal, familyId?: string) => Promise<Readback>;
  write: (actor: string, id: string, change: CustomerAddressChange, signal: AbortSignal, familyId?: string) => Promise<CustomerAddressResult>;
};
export type AddressRecovery =
  | { kind: "no-attempt" | "unknown" | "unavailable" | "mismatch" }
  | { kind: "retry"; scope: Scope; expiresAt: number }
  | { kind: "confirmed" | "conflict"; address: CustomerAddress; expiresAt: number }
  | { kind: "rejected"; status: number };

const nonceRule = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
function parseAttempt(raw: string | null): Attempt | null {
  if (raw === null) return null;
  if (raw.length > 256) throw Error("ADDRESS_RECOVERY_INVALID");
  const value = parseJSONDocument(raw, "integer");
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("ADDRESS_RECOVERY_INVALID");
  const a = value as Record<string, unknown>;
  const { id, expectedVersion, nonce, fingerprint } = a;
  if (Object.keys(a).length !== 4 || !["id", "expectedVersion", "nonce", "fingerprint"].every(k => Object.hasOwn(a, k)) ||
    !isCustomerAddressId(id) || typeof expectedVersion !== "number" || !Number.isSafeInteger(expectedVersion) ||
    expectedVersion < 0 || expectedVersion >= Number.MAX_SAFE_INTEGER ||
    typeof nonce !== "string" || !nonceRule.test(nonce) ||
    typeof fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(fingerprint)) throw Error("ADDRESS_RECOVERY_INVALID");
  return { id, expectedVersion, nonce, fingerprint };
}

function scope(a: Attempt): Scope {
  return { id: a.id, expectedVersion: a.expectedVersion };
}

// A local marker is not authorization or an owner receipt. It contains no
// address text, coordinates, bearer or receipt. Use the same actor namespace
// across routes and fresh controller instances; only DSH can resolve it.
export function createAddressRecovery(port: MutationRecoveryPort, owner: Owner) {
  const fingerprint = (actor: string, id: string, nonce: string, change: CustomerAddressChange) =>
    recoveryHash(port, JSON.stringify([actor, id, nonce, change]));
  const keyFor = async (actor: string) => `bthwani.customer.address-attempt.v1.${await recoveryHash(port, actor)}`;

  return async function recover(actor: string, submitted: { id: string; change: CustomerAddressChange } | undefined,
    caller: AbortSignal, familyId?: string): Promise<AddressRecovery> {
    if (!isIdentityActorId(actor) || caller.aborted) return { kind: "unavailable" };
    const change = submitted && normalizeCustomerAddressChange(submitted.change);
    const id = submitted?.id;
    if (submitted && (!isCustomerAddressId(id) || !change)) return { kind: "unavailable" };
    return runMutationRecovery<AddressRecovery>(caller, async ({ signal, check, admit, dispatch }) => {
      const key = await keyFor(actor);
      check();
      return port.lock(key, signal, async () => {
        check();
        const raw = await port.read(key);
        const previous = parseAttempt(raw);
        check();

        async function clear(original: string) {
          check();
          if (await port.read(key) !== original) throw Error("ADDRESS_RECOVERY_CHANGED");
          check();
          await port.remove(key);
          check();
          if (await port.read(key) !== null) throw Error("ADDRESS_RECOVERY_NOT_CLEARED");
          check();
        }

        async function reconcile(attempt: Attempt, original: string): Promise<AddressRecovery> {
          const result = await owner.read(actor, attempt.id, signal, familyId);
          admit(result);
          if (result.kind === "found" && (result.address.id !== attempt.id || result.address.version < attempt.expectedVersion)) {
            return { kind: "unavailable" };
          }
          if (result.kind === "missing" || result.address.version === attempt.expectedVersion) {
            return { kind: "retry", scope: scope(attempt), expiresAt: result.expiresAt };
          }
          const address = result.address;
          // A later version cannot admit the old command again. Only the exact
          // next version with matching canonical data proves its effect.
          const actual = normalizeCustomerAddressChange({ cityId: address.cityId, label: address.label,
            details: address.details, latitude: address.latitude, longitude: address.longitude,
            expectedVersion: attempt.expectedVersion });
          const confirmed = address.version === attempt.expectedVersion + 1 && actual !== undefined &&
            await fingerprint(actor, attempt.id, attempt.nonce, actual) === attempt.fingerprint;
          admit(result);
          await clear(original);
          admit(result);
          return { kind: confirmed ? "confirmed" : "conflict", address, expiresAt: result.expiresAt };
        }

        if (previous && raw !== null) {
          const outcome = await reconcile(previous, raw);
          if (outcome.kind !== "retry" || !submitted || !change) return outcome;
          if (id !== previous.id || change.expectedVersion !== previous.expectedVersion ||
            await fingerprint(actor, previous.id, previous.nonce, change) !== previous.fingerprint) return { kind: "mismatch" };
          check();
          dispatch();
          try {
            const receipt = await owner.write(actor, previous.id, change, signal, familyId);
            if (receipt.actorId !== actor || !matchesCustomerAddressChange(receipt.address, previous.id, change)) return { kind: "unknown" };
            check();
          } catch {
            // An earlier attempt may have committed even if this retry is
            // rejected. Preserve the marker until owner readback resolves it.
            return { kind: "unknown" };
          }
          const readback = await reconcile(previous, raw);
          return readback.kind === "retry" ? { kind: "unknown" } : readback;
        }
        if (!submitted || !change || id === undefined) return { kind: "no-attempt" };
        const nonce = port.randomUUID().toLowerCase();
        const attempt: Attempt = { id, expectedVersion: change.expectedVersion, nonce,
          fingerprint: await fingerprint(actor, id, nonce, change) };
        const original = JSON.stringify(attempt);
        parseAttempt(original);
        check();
        await port.write(key, original);
        check();
        if (await port.read(key) !== original) return { kind: "unavailable" };
        dispatch();
        try {
          const receipt = await owner.write(actor, id, change, signal, familyId);
          if (receipt.actorId !== actor || !matchesCustomerAddressChange(receipt.address, id, change)) return { kind: "unknown" };
          check();
        } catch (cause) {
          check();
          if (definitiveAddressRejection(cause, "save") && cause instanceof DshPublicError) {
            // No preceding unknown generation: the admitted owner rejection
            // is sufficient to discard this uncommitted first command.
            await clear(original);
            return { kind: "rejected", status: cause.status };
          }
          return { kind: "unknown" };
        }
        const readback = await reconcile(attempt, original);
        return readback.kind === "retry" ? { kind: "unknown" } : readback;
      });
    });
  };
}
