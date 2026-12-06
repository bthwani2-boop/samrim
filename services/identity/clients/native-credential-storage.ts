import { IdentityClientError } from "./transport.ts";

export type NativeIdentityStore = Readonly<{
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}>;

export type NativeCredentialSnapshot = Readonly<{
  marker: string | null;
  bearer: string | null;
  refresh: string | null;
  binding: string | null;
}>;

export function sameNativeCredentialSnapshot(left: NativeCredentialSnapshot, right: NativeCredentialSnapshot): boolean {
  return left.marker === right.marker && left.bearer === right.bearer &&
    left.refresh === right.refresh && left.binding === right.binding;
}

const unknown = () => new IdentityClientError(0, "OPERATION_RESULT_UNKNOWN");

// One durable device-storage boundary for every native participant role.
// Callers serialize their own role lifecycle. SecureStore has no atomic
// multi-key CAS; observe the entire expected generation before and after
// each individual effect and stop on any conflicting or uncertain state.
export function createNativeCredentialStorage(store: NativeIdentityStore, role: "customer" | "merchant" | "captain") {
  const access = role === "customer" ? "bthwani.customer.synthetic-identity.v1" : `bthwani.${role}.synthetic-admission.v1`;
  const keys = { marker: access + ".pending.v1", bearer: access, refresh: access + ".refresh.v1", binding: access + ".binding.v1" } as const;
  async function read(): Promise<NativeCredentialSnapshot> {
    return Object.freeze({
      marker: await store.get(keys.marker), bearer: await store.get(keys.bearer),
      refresh: await store.get(keys.refresh), binding: await store.get(keys.binding),
    });
  }
  async function change(before: NativeCredentialSnapshot, field: keyof NativeCredentialSnapshot, value: string | null): Promise<NativeCredentialSnapshot> {
    if (!sameNativeCredentialSnapshot(before, await read())) throw unknown();
    if (before[field] === value) return before;
    const after = Object.freeze({ ...before, [field]: value });
    let failed = false, failure: unknown;
    try {
      if (value === null) await store.remove(keys[field]);
      else await store.put(keys[field], value);
    } catch (error) { failed = true; failure = error; }
    const observed = await read();
    if (sameNativeCredentialSnapshot(after, observed)) return observed;
    // A reported credential-write failure may be retained only when there
    // was no observed effect. Never reinterpret a changed generation.
    if (failed && value !== null && field !== "marker" && sameNativeCredentialSnapshot(before, observed)) throw failure;
    throw unknown();
  }
  async function clear(before: NativeCredentialSnapshot): Promise<void> {
    if (!before.marker) throw unknown();
    let expected = before;
    for (const field of ["refresh", "bearer", "binding", "marker"] as const) {
      expected = await change(expected, field, null);
    }
  }
  async function release(before: NativeCredentialSnapshot): Promise<NativeCredentialSnapshot> {
    if (!before.marker || !before.bearer || !before.refresh) throw unknown();
    return change(before, "marker", null);
  }
  return { read, change, clear, release };
}
