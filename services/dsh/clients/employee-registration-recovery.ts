import { isIdentityActorId } from "@bthwani/identity";
import { DshPublicError } from "./client-core.ts";
import { type EmployeeRegistration, type EmployeeRegistrationDraft, normalizeEmployeeRegistrationDraft, validEmployeeRegistration } from "./employees.ts";
import { parseRegistrationAttempt, type RegistrationAttempt, sameRegistrationGeneration } from "./registration-attempt.ts";

export type EmployeeRegistrationOutcome = "confirmed" | "invalid" | "denied" | "conflict" | "unknown";
export type EmployeeRegistrationRecovery = Readonly<{ key: string; attempt: RegistrationAttempt | null }>;
export interface EmployeeRegistrationRecoveryPort {
  read(key: string): Promise<string | null>;
  write(key: string, value: string): Promise<void>;
  lock<T>(key: string, action: () => Promise<T>): Promise<T>;
  digest(value: string): Promise<string>;
  randomUUID(): string;
}

/** Only the DSH client owns the DSH outcome vocabulary. Other owners and
 * unrelated exceptions must be interpreted at their own consumer boundary. */
export function employeeRegistrationErrorOutcome(error: unknown): Exclude<EmployeeRegistrationOutcome, "confirmed"> {
  if (!(error instanceof DshPublicError)) return "unknown";
  const { status, code } = error;
  switch (status) {
    case 400:
      return code === "EMPLOYEE_REGISTRATION_INVALID" ? "invalid" : "unknown";
    case 401:
      return code === "UNAUTHENTICATED" || code === "UNAUTHORIZED" ? "denied" : "unknown";
    case 403:
      return code === "EMPLOYEE_SCOPE_FORBIDDEN" || code === "MERCHANT_CONTEXT_CHANGED" || code === "FORBIDDEN" ? "denied" : "unknown";
    case 409:
      return code === "EMPLOYEE_OPERATION_REUSED" ? "conflict" : "unknown";
    default:
      return "unknown";
  }
}

async function recoveryDigest(port: EmployeeRegistrationRecoveryPort, value: string): Promise<string> {
  const digest = await port.digest(value);
  if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)) throw new Error("Invalid employee recovery digest");
  return digest;
}

export async function openEmployeeRegistrationRecovery(
  port: EmployeeRegistrationRecoveryPort, employer: "company" | "merchant", actorId: string,
): Promise<EmployeeRegistrationRecovery> {
  if ((employer !== "company" && employer !== "merchant") || !isIdentityActorId(actorId)) {
    throw new Error("Invalid employee recovery scope");
  }
  // Preserve the actor-wide legacy namespace; Store membership is not an employer.
  const scope = employer === "company" ? "operator" : "merchant";
  const digest = await recoveryDigest(port, JSON.stringify([actorId, "employee-registration"]));
  const key = "bthwani." + scope + ".employee-attempt." + digest;
  return { key, attempt: parseRegistrationAttempt(await port.read(key)) };
}

type Claim = { status: "claimed"; recovery: EmployeeRegistrationRecovery; input: EmployeeRegistration; replay: boolean }
  | { status: "changed" | "mismatch" | "invalid" };

function fingerprintFields(port: EmployeeRegistrationRecoveryPort, fields: EmployeeRegistrationDraft) {
  return recoveryDigest(port, JSON.stringify([fields.displayName, fields.department, fields.jobTitle, fields.startDate]));
}

export async function claimEmployeeRegistration(
  port: EmployeeRegistrationRecoveryPort, recovery: EmployeeRegistrationRecovery,
  draft: EmployeeRegistrationDraft, signal?: AbortSignal,
): Promise<Claim> {
  signal?.throwIfAborted();
  const canonical = normalizeEmployeeRegistrationDraft(draft);
  const fingerprint = await fingerprintFields(port, canonical);
  return port.lock(recovery.key, async () => {
    signal?.throwIfAborted();
    const current = parseRegistrationAttempt(await port.read(recovery.key));
    signal?.throwIfAborted();
    if (!sameRegistrationGeneration(current, recovery.attempt)) return { status: "changed" };

    const pending = current && !current.settled ? current : null;
    let fields = canonical;
    if (pending && pending.fingerprint !== fingerprint) {
      // Pre-existing attempts used ECMAScript trim. Reconstruct their exact
      // original fields only when their immutable fingerprint proves a match.
      // Never apply legacy normalization to a new operation.
      const legacy = {
        displayName: draft.displayName.trim(), department: draft.department.trim(),
        jobTitle: draft.jobTitle.trim(), startDate: draft.startDate.trim(),
      };
      if (pending.fingerprint !== await fingerprintFields(port, legacy)) return { status: "mismatch" };
      signal?.throwIfAborted();
      fields = legacy;
    }
    const attempt = pending ?? { fingerprint, operationId: port.randomUUID() };
    const input = { ...fields, operationId: attempt.operationId };
    if (!validEmployeeRegistration(input)) return { status: "invalid" };
    if (!pending) {
      const raw = JSON.stringify(attempt);
      parseRegistrationAttempt(raw);
      await port.write(recovery.key, raw);
    }
    signal?.throwIfAborted();
    return { status: "claimed", recovery: { key: recovery.key, attempt }, input, replay: pending !== null };
  });
}

export async function settleEmployeeRegistration(
  port: EmployeeRegistrationRecoveryPort, recovery: EmployeeRegistrationRecovery,
  outcome: EmployeeRegistrationOutcome, replay: boolean,
): Promise<EmployeeRegistrationRecovery> {
  if (outcome !== "confirmed" && (outcome !== "invalid" || replay)) return recovery;
  if (!recovery.attempt || recovery.attempt.settled) throw new Error("Missing pending employee recovery identity");

  const attempt: RegistrationAttempt = { ...recovery.attempt, settled: true };
  return port.lock(recovery.key, async () => {
    const current = parseRegistrationAttempt(await port.read(recovery.key));
    if (sameRegistrationGeneration(current, attempt)) return { key: recovery.key, attempt };
    if (!sameRegistrationGeneration(current, recovery.attempt)) throw new Error("Employee recovery changed before settlement");
    // Retain the opaque last generation to prevent a stale tab from claiming anew.
    await port.write(recovery.key, JSON.stringify(attempt));
    return { key: recovery.key, attempt };
  });
}
