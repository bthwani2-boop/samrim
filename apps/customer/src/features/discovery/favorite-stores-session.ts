import {
  DshPublicError, getCustomerFavoriteStore, isFavoriteStoreId, listCustomerFavoriteStores, setCustomerFavoriteStore,
} from "@bthwani/dsh";
import { IdentityClientError, type VerifiedIdentitySession } from "@bthwani/identity";
import type { createCustomerNativeSession } from "../access/customer-native-session.ts";

type Admission = (signal: AbortSignal) => Promise<{ enabled: boolean; session: VerifiedIdentitySession | null }>;
type NativeDependencies = {
  configuration: () => {
    platform: string; isDevice: boolean | null | undefined;
    identityOrigin: string | undefined; dshOrigin: string | undefined;
  };
  readAdmission: Admission;
  withRead: ReturnType<typeof createCustomerNativeSession>["withRead"];
};

export const favoriteDenied = () => new DshPublicError(401, "UNAUTHORIZED");
export const favoriteInvalid = () => new DshPublicError(400, "INVALID_REQUEST");
export const favoriteUnavailable = () => new DshPublicError(503, "OWNER_UNAVAILABLE");
const uncertain = () => new DshPublicError(503, "OPERATION_RESULT_UNKNOWN");

// A single bounded lifetime covers admission, owner exchange and readback.
// Dispatched writes remain uncertain until the verified owner receipt.
export async function runFavoriteOperation<T>(
  caller: AbortSignal, mutation: boolean,
  run: (lifetime: AbortSignal, dispatch: () => void) => Promise<T>,
): Promise<T> {
  caller.throwIfAborted();
  const deadline = new AbortController();
  const lifetime = AbortSignal.any([caller, deadline.signal]);
  let dispatched = false;
  let interrupt!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    interrupt = () => reject(dispatched ? uncertain() : favoriteUnavailable());
    lifetime.addEventListener("abort", interrupt, { once: true });
  });
  const timer = setTimeout(() => deadline.abort(), 15000);
  try {
    const result = await Promise.race([run(lifetime, () => {
      lifetime.throwIfAborted();
      dispatched = mutation;
    }), stopped]);
    lifetime.throwIfAborted();
    return result;
  } catch (cause) {
    if (dispatched) throw uncertain();
    if (lifetime.aborted) throw favoriteUnavailable();
    if (cause instanceof DshPublicError && cause.status === 401 && cause.code === "UNAUTHORIZED") throw cause;
    throw favoriteUnavailable();
  } finally {
    clearTimeout(timer);
    lifetime.removeEventListener("abort", interrupt);
  }
}

export async function verifyFavoriteActor(admission: Admission, signal: AbortSignal, actor?: string) {
  signal.throwIfAborted();
  const state = await admission(signal).catch(cause => {
    signal.throwIfAborted();
    if (cause instanceof IdentityClientError &&
      ((cause.status === 401 && cause.code === "UNAUTHORIZED") ||
        (cause.status === 403 && cause.code === "FORBIDDEN"))) throw favoriteDenied();
    throw favoriteUnavailable();
  });
  signal.throwIfAborted();
  if (!state.enabled) throw favoriteUnavailable();
  if (state.session?.role !== "customer" ||
    (actor !== undefined && actor !== state.session.actorId) ||
    !(Date.parse(state.session.sessionExpiresAt) > Date.now())) throw favoriteDenied();
  return state.session;
}

function isolatedOrigin(config: ReturnType<NativeDependencies["configuration"]>): string {
  const { platform, isDevice, identityOrigin: identity, dshOrigin: dsh } = config;
  if (platform !== "android" || isDevice !== false || !identity || !dsh ||
    !/^http:\/\/10\.0\.2\.2:[1-9][0-9]{0,4}$/.test(identity) ||
    !/^http:\/\/10\.0\.2\.2:[1-9][0-9]{0,4}$/.test(dsh)) throw favoriteUnavailable();
  try {
    const i = new URL(identity), d = new URL(dsh);
    if (i.origin === identity && d.origin === dsh && i.port !== d.port) return dsh;
  } catch { /* Reject malformed configuration. */ }
  throw favoriteUnavailable();
}

// Identity owns the verified native session; DSH owns the favorite state.
export function createNativeFavoriteStores(dependencies: NativeDependencies) {
  function verifyFavoriteSession(signal: AbortSignal, actor?: string) {
    return runFavoriteOperation(signal, false, lifetime => verifyFavoriteActor(dependencies.readAdmission, lifetime, actor));
  }

  function execute<T extends { actorId: string }>(
    signal: AbortSignal, expected: string | undefined, mutation: boolean,
    operation: (owner: string, bearer: string, actor: string, lifetime: AbortSignal) => Promise<T>,
  ) {
    return runFavoriteOperation(signal, mutation, async (lifetime, dispatch) => {
      const origin = isolatedOrigin(dependencies.configuration());
      const before = await verifyFavoriteActor(dependencies.readAdmission, lifetime, expected);
      const result = await dependencies.withRead(lifetime, bearer => {
        dispatch();
        // The existing native session owner revalidates even when this
        // callback rejects. Do not expose DSH refusal as Identity denial.
        return operation(origin, bearer, before.actorId, lifetime).catch(() => { throw favoriteUnavailable(); });
      }, before.actorId);
      lifetime.throwIfAborted();
      if (result.kind !== "ready") throw result.kind === "signed-out" ? favoriteDenied() : favoriteUnavailable();
      const expiresAt = Math.min(Date.parse(before.sessionExpiresAt), result.expiresAt);
      if (!(expiresAt > Date.now())) throw favoriteDenied();
      if (result.value.actorId !== before.actorId) throw favoriteUnavailable();
      return { value: result.value, expiresAt };
    });
  }

  return {
    verifyFavoriteSession,
    readFavoriteStores(signal: AbortSignal, actor?: string, after?: string) {
      if (after !== undefined && !isFavoriteStoreId(after)) return Promise.reject(favoriteInvalid());
      return execute(signal, actor, false, (owner, bearer, current, lifetime) =>
        listCustomerFavoriteStores(owner, bearer, current, after, lifetime));
    },
    readFavoriteStore(signal: AbortSignal, id: string, actor?: string) {
      if (!isFavoriteStoreId(id)) return Promise.reject(favoriteInvalid());
      return execute(signal, actor, false, (owner, bearer, current, lifetime) =>
        getCustomerFavoriteStore(owner, bearer, current, id, lifetime));
    },
    writeFavoriteStore(signal: AbortSignal, actor: string, id: string, favorite: boolean) {
      if (!isFavoriteStoreId(id) || typeof favorite !== "boolean" || typeof actor !== "string" || !actor) {
        return Promise.reject(favoriteInvalid());
      }
      return execute(signal, actor, true, (owner, bearer, current, lifetime) =>
        setCustomerFavoriteStore(owner, bearer, current, id, favorite, lifetime));
    },
  };
}
