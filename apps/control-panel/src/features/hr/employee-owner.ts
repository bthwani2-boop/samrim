import { createBrowserEmployees } from "@bthwani/dsh";
import type { BrowserIdentitySession } from "@bthwani/identity";
import { operatorOwnerOrigins } from "../session/operator-browser-session.ts";

/** Company employment is owned by DSH; the initiating Operator family is
 * captured by the caller, never reselected during a command. */
export function employeeOwner(session: BrowserIdentitySession) {
  return createBrowserEmployees(operatorOwnerOrigins.identity, operatorOwnerOrigins.dsh, session, { kind: "company" });
}
