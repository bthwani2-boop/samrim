import { captureJsonRecord } from "@bthwani/http-json";
import { isIdentityActorId } from "@bthwani/identity";
import { withLockedRecoveryGeneration } from "@bthwani/recovery-lock";
import { type EmployeeRegistration, type EmployeeRegistrationDraft, normalizeEmployeeRegistrationDraft, validEmployeeRegistration } from "./employees.ts";
import { captureOperationAttempt, type OperationAttempt, parseOperationAttempt, sameOperationGeneration } from "./operation-attempt.ts";
import { DshPublicError } from "./owner-error.ts";

export type EmployeeRegistrationOutcome = "confirmed" | "invalid" | "denied" | "conflict" | "unknown";
export type EmployeeRegistrationRecovery = Readonly<{ key: string; attempt: OperationAttempt | null }>;
function captureRecovery(value: unknown): EmployeeRegistrationRecovery {
  const record = captureJsonRecord(value, ["key", "attempt"]);
  if (!record || typeof record.key !== "string" ||
      !/^bthwani\.(operator|merchant)\.employee-attempt\.[a-f0-9]{64}$/.test(record.key) ||
      record.key.endsWith("\n")) throw new Error("Invalid employee recovery scope");
  return Object.freeze({ key: record.key, attempt: captureOperationAttempt(record.attempt) });
}

export interface EmployeeRegistrationRecoveryPort {
  read(key: string): Promise<string | null>;
  write(key: string, value: string): Promise<void>;
  lock<T>(key: string, action: () => Promise<T>, signal?: AbortSignal): Promise<T>;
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
  port: EmployeeRegistrationRecoveryPort, employer: "company" | "merchant", actorId: string, signal?: AbortSignal,
): Promise<EmployeeRegistrationRecovery> {
  signal?.throwIfAborted();
  if ((employer !== "company" && employer !== "merchant") || !isIdentityActorId(actorId)) {
    throw new Error("Invalid employee recovery scope");
  }
  // Preserve the actor-wide legacy namespace; Store membership is not an employer.
  const scope = employer === "company" ? "operator" : "merchant";
  const digest = await recoveryDigest(port, JSON.stringify([actorId, "employee-registration"]));
  const key = "bthwani." + scope + ".employee-attempt." + digest;
  return visitEmployeeRecovery(port, key, async generation => Object.freeze({ key, attempt: generation.attempt }), signal);
}

type Claim = { status: "claimed"; recovery: EmployeeRegistrationRecovery; input: EmployeeRegistration; replay: boolean }
  | { status: "changed" | "mismatch" | "invalid" };

function fingerprintFields(port: EmployeeRegistrationRecoveryPort, fields: EmployeeRegistrationDraft) {
  return recoveryDigest(port, JSON.stringify([fields.displayName, fields.department, fields.jobTitle, fields.startDate]));
}

// DSH owns registration semantics and the opaque storage identity. A caller-bound
// observation or claim retains its admission through native lock acquisition,
// durable readback and release. Settlement of an already dispatched operation
// deliberately has no presentation signal.
type RecoveryAction<R> = Parameters<typeof withLockedRecoveryGeneration<OperationAttempt, R>>[1];
async function visitEmployeeRecovery<R>(
  port: EmployeeRegistrationRecoveryPort, key: string, action: RecoveryAction<R>,
  signal?: AbortSignal, changed = new Error("Employee recovery generation changed"),
): Promise<R> {
  const check = () => signal?.throwIfAborted();
  check();
  const result = await port.lock(key, () => withLockedRecoveryGeneration<OperationAttempt, R>({
    read: () => port.read(key),
    write: raw => {
      // HR never deletes the last opaque registration generation.
      if (raw === null) throw changed;
      return port.write(key, raw);
    },
    capture: parseOperationAttempt,
    encode: attempt => JSON.stringify(attempt),
    check,
    changed: () => changed,
    unconfirmed: () => new Error("Employee recovery persistence unverified"),
  }, action), signal);
  check();
  return result;
}

export async function claimEmployeeRegistration(
  port: EmployeeRegistrationRecoveryPort, recovery: EmployeeRegistrationRecovery,
  draft: EmployeeRegistrationDraft, signal?: AbortSignal,
): Promise<Claim> {
  signal?.throwIfAborted();
  const opened = captureRecovery(recovery);
  const fields = captureJsonRecord(draft, ["displayName", "department", "jobTitle", "startDate"]);
  if (!fields || typeof fields.displayName !== "string" || typeof fields.department !== "string" ||
      typeof fields.jobTitle !== "string" || typeof fields.startDate !== "string") return { status: "invalid" };
  const snapshot = { displayName: fields.displayName, department: fields.department, jobTitle: fields.jobTitle, startDate: fields.startDate };
  const canonical = normalizeEmployeeRegistrationDraft(snapshot);
  const fingerprint = await fingerprintFields(port, canonical);
  const changed = new Error("Employee recovery generation changed");
  try {
    return await visitEmployeeRecovery<Claim>(port, opened.key, async generation => {
      const current = generation.attempt;
      if (!sameOperationGeneration(current, opened.attempt)) return { status: "changed" };
      const pending = current && !current.settled ? current : null;
      let fields = canonical;
      if (pending && pending.fingerprint !== fingerprint) {
        // Match the historical input normalization only for a retained
        // original attempt; never widen the new command's owner contract.
        const legacy = {
          displayName: snapshot.displayName.trim(), department: snapshot.department.trim(),
          jobTitle: snapshot.jobTitle.trim(), startDate: snapshot.startDate.trim(),
        };
        if (pending.fingerprint !== await fingerprintFields(port, legacy)) return { status: "mismatch" };
        signal?.throwIfAborted();
        fields = legacy;
      }
      const attempt = pending ?? captureOperationAttempt({ fingerprint, operationId: port.randomUUID() });
      if (!attempt) throw new Error("Invalid employee recovery attempt");
      const input = Object.freeze({ ...fields, operationId: attempt.operationId });
      if (!validEmployeeRegistration(input)) return { status: "invalid" };
      // A replay retains the original serialized bytes. A new claim is
      // eligible for dispatch only after exact final durable readback.
      if (pending) await generation.confirm();
      else await generation.replace(attempt);
      return Object.freeze({ status: "claimed", recovery: Object.freeze({ key: opened.key, attempt }), input, replay: pending !== null });
    }, signal, changed);
  } catch (error) {
    signal?.throwIfAborted();
    if (error === changed) return { status: "changed" };
    throw error;
  }
}

export async function settleEmployeeRegistration(
  port: EmployeeRegistrationRecoveryPort, recovery: EmployeeRegistrationRecovery,
  outcome: EmployeeRegistrationOutcome, replay: boolean,
): Promise<EmployeeRegistrationRecovery> {
  const opened = captureRecovery(recovery);
  const terminal = outcome === "confirmed" || (outcome === "invalid" && !replay);
  if (terminal && (!opened.attempt || opened.attempt.settled)) throw new Error("Missing pending employee recovery identity");
  const attempt: OperationAttempt | null = terminal && opened.attempt
    ? Object.freeze({ ...opened.attempt, settled: true }) : opened.attempt;
  return visitEmployeeRecovery(port, opened.key, async generation => {
    const current = generation.attempt;
    const matches = sameOperationGeneration(current, attempt);
    if (!matches && (!terminal || !sameOperationGeneration(current, opened.attempt))) {
      throw new Error("Employee recovery changed before settlement");
    }
    // All outcomes observe the exact retained generation. Nonterminal
    // outcomes never write or grant permission to allocate a new identity.
    // Terminal settlement remains independent of the initiating view.
    if (matches) await generation.confirm();
    else await generation.replace(attempt);
    return Object.freeze({ key: opened.key, attempt });
  });
}
