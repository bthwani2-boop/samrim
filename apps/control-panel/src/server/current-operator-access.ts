import "server-only";
import { IdentityClientError, isIdentityCredential, reviewOriginalOperatorPermissions } from "@bthwani/identity";
import { cookies } from "next/headers";
import { cache } from "react";
import { type OperatorAccessState, type OriginalOperatorPermissionState, readOperatorAccessState, readOriginalOperatorPermissionState } from "./operator-passkey-access";
import { operatorCredentialNames, resolveIsolatedOperatorConfig } from "./operator-passkey-config";

// React cache is scoped to one server render/request, not a shared actor cache.
// Every new navigation rechecks the Identity owner; missing service fails closed.
const currentOperatorConnection = cache(async () => {
  const config = resolveIsolatedOperatorConfig(process.env);
  if (!config) return null;
  const bearer = (await cookies()).get(operatorCredentialNames(config).access)?.value;
  return isIdentityCredential(bearer) ? { config, bearer } : null;
});

export async function currentOperatorCredential() {
  return (await currentOperatorConnection())?.bearer;
}

export const currentOperatorAccessState = cache(async (): Promise<OperatorAccessState> => {
  const connection = await currentOperatorConnection();
  return connection ? readOperatorAccessState(connection.config, connection.bearer) : { status: "signed-out" };
});

export async function currentOperatorAccess() {
  const result = await currentOperatorAccessState();
  return result.status === "verified" ? result.access : null;
}

export const currentOriginalOperatorPermissionState = cache(async (): Promise<OriginalOperatorPermissionState> => {
  const [connection, state] = await Promise.all([currentOperatorConnection(), currentOperatorAccessState()]);
  if (state.status !== "verified") return { status: state.status };
  if (!connection) return { status: "unavailable" };
  return readOriginalOperatorPermissionState(connection.config, connection.bearer, state.access.actorId);
});

export async function reviewOperatorPermissions(actorId: string) {
  const [connection, original] = await Promise.all([
    currentOperatorConnection(), currentOriginalOperatorPermissionState(),
  ]);
  if (original.status !== "verified") return {
    status: original.status === "unavailable" ? "unavailable" : "denied",
  } as const;
  if (!connection) return { status: "unavailable" } as const;
  if (actorId === original.actorId) {
    return { status: "available", originalActorId: original.actorId, permissions: original.permissions } as const;
  }
  try {
    const permissions = await reviewOriginalOperatorPermissions(connection.config.identityOrigin,
      connection.bearer, actorId, AbortSignal.timeout(4000));
    return { status: "available", originalActorId: original.actorId, permissions } as const;
  } catch (error) {
    if (error instanceof IdentityClientError) {
      if (error.status === 404 && error.code === "NOT_FOUND") return { status: "notFound" } as const;
      if ((error.status === 401 && error.code === "UNAUTHORIZED") ||
          (error.status === 403 && error.code === "FORBIDDEN")) return { status: "denied" } as const;
    }
    return { status: "unavailable" } as const;
  }
}
