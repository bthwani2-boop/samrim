import { captureJsonRecord } from "@bthwani/http-json";
import { isIdentityActorId } from "@bthwani/identity";
import { type EmployeeRegistration, type EmployeeRegistrationDraft, normalizeEmployeeRegistrationDraft, validEmployeeRegistration } from "./employees.ts";
import { DshPublicError } from "./owner-error.ts";
import { captureRegistrationAttempt, parseRegistrationAttempt, type RegistrationAttempt, sameRegistrationGeneration } from "./registration-attempt.ts";

export type EmployeeRegistrationOutcome = "confirmed" | "invalid" | "denied" | "conflict" | "unknown";
export type EmployeeRegistrationRecovery = Readonly<{ key: string; attempt: RegistrationAttempt | null }>;
function captureRecovery(value: unknown): EmployeeRegistrationRecovery {
  const record = captureJsonRecord(value, ["key", "attempt"]);
  if (!record || typeof record.key !== "string" ||
      !/^bthwani\.(operator|merchant)\.employee-attempt\.[a-f0-9]{64}$/.test(record.key) ||
      record.key.endsWith("\n")) throw new Error("Invalid employee recovery scope");
  return Object.freeze({ key: record.key, attempt: captureRegistrationAttempt(record.attempt) });
}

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
  return Object.freeze({ key, attempt: parseRegistrationAttempt(await port.read(key)) });
}

type Claim = { status: "claimed"; recovery: EmployeeRegistrationRecovery; input: EmployeeRegistration; replay: boolean }
  | { status: "changed" | "mismatch" | "invalid" };

function fingerprintFields(port: EmployeeRegistrationRecoveryPort, fields: EmployeeRegistrationDraft) {
  return recoveryDigest(port, JSON.stringify([fields.displayName, fields.department, fields.jobTitle, fields.startDate]));
}

async function reconcileGeneration(
  port: EmployeeRegistrationRecoveryPort, key: string, observed: string | null,
  next?: RegistrationAttempt, signal?: AbortSignal,
): Promise<boolean> {
  const current = await port.read(key);
  signal?.throwIfAborted();
  if (current !== observed) return false;
  if (next !== undefined) {
    const encoded = JSON.stringify(next);
    parseRegistrationAttempt(encoded);
    await port.write(key, encoded);
    if (await port.read(key) !== encoded) throw new Error("Employee recovery persistence unverified");
  }
  signal?.throwIfAborted();
  return true;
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
  return port.lock(opened.key, async () => {
    signal?.throwIfAborted();
    const observed = await port.read(opened.key);
    const current = parseRegistrationAttempt(observed);
    signal?.throwIfAborted();
    if (!sameRegistrationGeneration(current, opened.attempt)) return { status: "changed" };

    const pending = current && !current.settled ? current : null;
    let fields = canonical;
    if (pending && pending.fingerprint !== fingerprint) {
      // Historical attempts used ECMAScript trim. Match only the original
      // input snapshot; never apply legacy normalization to a new operation.
      const legacy = {
        displayName: snapshot.displayName.trim(), department: snapshot.department.trim(),
        jobTitle: snapshot.jobTitle.trim(), startDate: snapshot.startDate.trim(),
      };
      if (pending.fingerprint !== await fingerprintFields(port, legacy)) return { status: "mismatch" };
      signal?.throwIfAborted();
      fields = legacy;
    }
    const attempt = pending ?? captureRegistrationAttempt({ fingerprint, operationId: port.randomUUID() });
    if (!attempt) throw new Error("Invalid employee recovery attempt");
    const input = Object.freeze({ ...fields, operationId: attempt.operationId });
    if (!validEmployeeRegistration(input)) return { status: "invalid" };
    // A replay must preserve the original bytes. New claims require durable
    // readback before any consumer is allowed to dispatch the command.
    if (!await reconcileGeneration(port, opened.key, observed, pending ? undefined : attempt, signal)) return { status: "changed" };
    return Object.freeze({ status: "claimed", recovery: Object.freeze({ key: opened.key, attempt }), input, replay: pending !== null });
  });
}

export async function settleEmployeeRegistration(
  port: EmployeeRegistrationRecoveryPort, recovery: EmployeeRegistrationRecovery,
  outcome: EmployeeRegistrationOutcome, replay: boolean,
): Promise<EmployeeRegistrationRecovery> {
  const opened = captureRecovery(recovery);
  if (outcome !== "confirmed" && (outcome !== "invalid" || replay)) return opened;
  if (!opened.attempt || opened.attempt.settled) throw new Error("Missing pending employee recovery identity");

  const attempt: RegistrationAttempt = Object.freeze({ ...opened.attempt, settled: true });
  return port.lock(opened.key, async () => {
    const observed = await port.read(opened.key);
    const current = parseRegistrationAttempt(observed);
    const settled = sameRegistrationGeneration(current, attempt);
    if (!settled && !sameRegistrationGeneration(current, opened.attempt)) throw new Error("Employee recovery changed before settlement");
    // Retain the opaque last generation to prevent a stale tab from claiming anew.
    if (!await reconcileGeneration(port, opened.key, observed, settled ? undefined : attempt)) throw new Error("Employee recovery changed before settlement");
    return Object.freeze({ key: opened.key, attempt });
  });
}
