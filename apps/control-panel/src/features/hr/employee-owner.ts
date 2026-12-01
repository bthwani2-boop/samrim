import { isIdentityCredential } from "@bthwani/identity";
import "server-only";
import { cookies } from "next/headers";
import { currentOperatorAccess } from "../../server/current-operator-access";
import { isolatedOperatorOrigin, OPERATOR_COOKIE } from "../../server/operator-passkey-config";

export async function employeeOwner() {
  const access = await currentOperatorAccess();
  const bearer = (await cookies()).get(OPERATOR_COOKIE)?.value;
  if (!access?.grants.includes("hr") || !isIdentityCredential(bearer)) {
    return { status: "denied" } as const;
  }
  const origin = isolatedOperatorOrigin(process.env.OPERATOR_POLICY_DSH_ORIGIN);
  if (!origin) return { status: "unavailable" } as const;
  return { status: "available", origin, bearer, actorId: access.actorId } as const;
}
