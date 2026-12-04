import { parseJSONDocument } from "@bthwani/http-json";

export type ImportAttempt = Readonly<{ runId: string; fingerprint: string }>;

export function parseImportAttempt(raw: string | null): ImportAttempt | null {
  if (raw === null) return null;
  const document = parseJSONDocument(raw, "integer");
  if (!document || typeof document !== "object" || Array.isArray(document)) throw new Error("INVALID_RECOVERY");
  const a = document as Record<string, unknown>;
  if (Object.keys(a).length !== 2 || !Object.hasOwn(a, "runId") || !Object.hasOwn(a, "fingerprint") ||
      typeof a.runId !== "string" || !/^[A-Za-z0-9._-]{8,128}$/.test(a.runId) ||
      typeof a.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(a.fingerprint)) throw new Error("INVALID_RECOVERY");
  return Object.freeze({ runId: a.runId, fingerprint: a.fingerprint });
}
