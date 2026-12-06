import { decodeHTTPText, discardResponse, HttpBodyError, parseJSONDocument, readBoundedBody } from "@bthwani/http-json";
import { isolatedIdentityStorageOrigin } from "@bthwani/identity";

/** Shared DSH SDK error, endpoint validation and bounded owner-response decoding. */
export class DshPublicError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string) {
    super(code);
    this.name = "DshPublicError";
    this.status = status;
    this.code = code;
  }
}

export function browserDshOriginAdmitted(origin: unknown): origin is string {
  if (typeof origin !== "string") return false;
  try {
    const url = new URL(origin);
    return url.origin === origin && url.protocol === "http:" && url.hostname === "dsh.bthwani.localhost" &&
      /^[1-9][0-9]{0,4}$/.test(url.port) && Number(url.port) <= 65535;
  } catch { return false; }
}

/** Admit a serialized HTTP(S) origin, optionally followed by one root slash.
 * Preserve the original wire form and distinguish owner transport from a
 * public Customer link. The canonical Customer development site is a link
 * destination only; it must never receive DSH requests or native credentials.
 */
export function configuredOrigin(value: unknown, audience: "owner" | "anonymous-owner" | "storefront" = "owner"): URL {
  if (value === "") throw new DshPublicError(0, "DSH_ENDPOINT_NOT_CONFIGURED");
  if (typeof value !== "string") throw new DshPublicError(0, "DSH_ENDPOINT_INVALID");
  let root: URL;
  try {
    root = new URL(value);
  } catch {
    throw new DshPublicError(0, "DSH_ENDPOINT_INVALID");
  }
  const canonical = value === root.origin || value === `${root.origin}/`;
  const local = root.hostname === "localhost" || root.hostname === "127.0.0.1";
  const development = audience === "storefront"
    ? local || root.origin === "http://customer.bthwani.localhost:8081"
    : local || root.hostname === "10.0.2.2" || (audience === "anonymous-owner" && browserDshOriginAdmitted(value));
  const admitted = root.protocol === "https:" || (root.protocol === "http:" && development);
  if (!canonical || root.port === "0" || !admitted) {
    throw new DshPublicError(0, "DSH_ENDPOINT_UNSAFE");
  }
  return root;
}

/** Exact isolated DSH HTTP origin; never coerce or normalize an input. */
export function isIsolatedDshOrigin(value: unknown, audience: "ip-only" | "local" = "ip-only"): value is string {
  if (typeof value !== "string") return false;
  try {
    const root = configuredOrigin(value);
    return value === root.origin && root.protocol === "http:" && Boolean(root.port) &&
      (root.hostname === "127.0.0.1" || root.hostname === "10.0.2.2" ||
        (audience === "local" && root.hostname === "localhost"));
  } catch { return false; }
}

/** Native isolated-development owner selection. The fixed loopback pair is
 * the same-port ADB reverse topology on a physical device or emulator.
 * The emulator host alias requires positive emulator evidence.
 * Selecting an endpoint never grants actor or operation authority.
 */
export function isolatedNativeDshOrigin(
  platform: string,
  physical: boolean | null | undefined,
  identity: string | undefined,
  owner: string | undefined,
  development: boolean,
): string | null {
  if (platform !== "android" || development !== true ||
      (physical !== true && physical !== false)) return null;
  const identityOrigin = isolatedIdentityStorageOrigin(identity, "http");
  if (identityOrigin === null || !isIsolatedDshOrigin(owner)) return null;
  const identityAddress = new URL(identityOrigin);
  const ownerAddress = new URL(owner);
  if (identityAddress.hostname === "127.0.0.1" &&
      identityAddress.port === "3211" && ownerAddress.hostname === "127.0.0.1" &&
      ownerAddress.port === "3212") return owner;
  return physical === false && identityAddress.hostname === "10.0.2.2" &&
    ownerAddress.hostname === "10.0.2.2" &&
    identityAddress.port !== ownerAddress.port ? owner : null;
}

/** Compose an owner-relative path without ever resolving untrusted data as
 * an authority. The caller's route-specific admission still owns selectors.
 * Do not normalize dot segments or accept alternate URL forms.
 */
export function endpoint(baseUrl: string, path: string, audience: "owner" | "anonymous-owner" = "owner"): URL {
  const root = configuredOrigin(baseUrl, audience);
  if (typeof path !== "string") throw new DshPublicError(0, "DSH_ENDPOINT_INVALID");
  const separator = path.indexOf("?");
  const pathname = separator === -1 ? path : path.slice(0, separator);
  const search = separator === -1 ? "" : path.slice(separator);
  if (!pathname.startsWith("/") || pathname.startsWith("//") || path.includes("\\") ||
    path.includes("#") || Array.from(path).some(character =>
      character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127) ||
    /(^|\/)(?:\.|%2e){1,2}(\/|$)/i.test(pathname)) {
    throw new DshPublicError(0, "DSH_ENDPOINT_UNSAFE");
  }
  if (audience === "anonymous-owner" && !pathname.startsWith("/v1/public/") && pathname !== "/v1/captain-interest") {
    throw new DshPublicError(0, "DSH_ENDPOINT_UNSAFE");
  }
  // The URL already has the admitted scheme, host and port. Only path and
  // query slots can be populated by resource selectors; never reparse them
  // as a relative/absolute URL that can affect the network destination.
  root.pathname = pathname;
  root.search = search;
  return root;
}

/** Anonymous operations may address the named browser owner without permitting native bearer transport to that host. */
export function anonymousOwnerEndpoint(baseUrl: string, path: string): URL {
  return endpoint(baseUrl, path, "anonymous-owner");
}

/** Bound the UTF-8 representation without allocating an encoded copy or
 * requiring browser-only globals in native clients. Lone surrogates have
 * no valid UTF-8 representation and must not be silently replaced.
 */
export function utf8Within(value: string, maxBytes: number): boolean {
  if (value.length > maxBytes) return false;
  let bytes = 0;
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (character.length === 2) bytes += 4;
    else if (code >= 0xd800 && code <= 0xdfff) return false;
    else bytes += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : 3;
    if (bytes > maxBytes) return false;
  }
  return true;
}

/** Match Go strings.TrimSpace (Unicode White_Space, including NEL but not BOM).
 * Scan each edge once; never rescan interior whitespace or normalize the body.
 * Callers retain their own scalar limits and forbidden-character rules.
 */
export function trimOwnerWhitespace(value: string): string {
  const whitespace = /\p{White_Space}/u;
  let start = 0;
  let end = value.length;
  while (start < end && whitespace.test(value.charAt(start))) start++;
  while (end > start && whitespace.test(value.charAt(end - 1))) end--;
  return value.slice(start, end);
}

/** DSH OpenAPI PublicId, also valid in HTML pattern UnicodeSets mode. */
export const publicIdInputPattern = String.raw`[a-z0-9\-]{1,64}`;
const publicIdPattern = new RegExp("^(?:" + publicIdInputPattern + ")$");

/** Primitive ASCII identifier, not resource authorization. */
export function isPublicId(value: unknown): value is string {
  return typeof value === "string" && publicIdPattern.test(value);
}

/** DSH command and import identity syntax; no authority is conveyed by an ID. */
export function isDshOperationId(value: unknown): value is string {
  return typeof value === "string" && value.length >= 8 && value.length <= 128 && !/[^A-Za-z0-9._-]/.test(value);
}

/** Bounded wire alphabet only; the issuing operation still owns cursor scope. */
export function isDshOpaqueCursor(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 512 && !/[^A-Za-z0-9_-]/.test(value);
}

/** Exclusive positive version cursor in the owner's signed bigint domain. */
export function isDshInt64VersionCursor(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 19 &&
    value[0] !== "0" && !/[^0-9]/.test(value) && BigInt(value) <= 9223372036854775807n;
}

/** Version cursors for projections whose wire versions are safe JS integers. */
export function isDshSafeVersionCursor(value: unknown): value is string {
  return isDshInt64VersionCursor(value) && BigInt(value) <= BigInt(Number.MAX_SAFE_INTEGER);
}

/** Validate the DSH advisory tariff envelope without recalculating the owner tariff.
 * Each metre contributes 1..100000000 YER per kilometre; the owner rounds
 * the cumulative fee up once. The zero-distance fee is exactly zero.
 */
export function isAdvisoryDistanceFee(feeYer: unknown, distanceMetres: unknown): feeYer is string {
  if (typeof distanceMetres !== "number" || !Number.isInteger(distanceMetres) ||
    distanceMetres < 0 || distanceMetres > 2147483647 ||
    typeof feeYer !== "string" || !/^(0|[1-9]\d{0,14})$/.test(feeYer)) return false;
  const distance = BigInt(distanceMetres);
  const fee = BigInt(feeYer);
  return fee >= (distance + 999n) / 1000n && fee <= distance * 100000n;
}

export function onlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every(key => allowed.includes(key));
}

/** Admit Gregorian owner timestamps, preserving their original offset and
 * fractional precision. Go time.Time does not support leap-second notation.
 * Validate the local calendar before any offset conversion: Date.parse
 * alone normalizes impossible calendar dates and 24:00.
 */
export function isDateTime(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = /^(\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  const wall = match?.[1];
  if (!wall || match[0] !== value) return false;
  const instant = Date.parse(wall + "Z");
  return Number.isFinite(instant) && new Date(instant).toISOString().slice(0, 19) === wall;
}

/** Split an admitted owner timestamp without backtracking or losing wire precision. */
export function ownerDateTimeParts(stamp: string): { wholeSecond: string; fraction: string; significantFraction: string } {
  const offset = stamp.endsWith("Z") ? "Z" : stamp.slice(-6);
  const fraction = stamp.charAt(19) === "." ? stamp.slice(20, stamp.length - offset.length) : "";
  let end = fraction.length;
  while (end > 0 && fraction.charCodeAt(end - 1) === 48) end--;
  return { wholeSecond: stamp.slice(0, 19) + offset, fraction, significantFraction: fraction.slice(0, end) };
}

/** Persisted PostgreSQL timestamps have microsecond precision. Historical
 * command receipts may use a wider domain and must not call this predicate.
 * Callers first admit the original timestamp with isDateTime.
 */
export function ownerTimestampFitsStorage(stamp: string | null | undefined): boolean {
  return !stamp || ownerDateTimeParts(stamp).significantFraction.length <= 6;
}

const bodyDeadlineMs = 5_000;

// Header acquisition and the separately documented body-read phase retain
// distinct budgets. A timer wakes stalled I/O; the monotonic deadline is the
// admission authority even when a ready microtask runs before that timer.
const headerDeadlineMs = 10_000;

export async function fetchOwnerHeaders(input: string | URL, init: RequestInit): Promise<Response> {
  const caller = init.signal;
  const stale = () => new DshPublicError(0, "OWNER_RESPONSE_STALE");
  const expired = () => new Error("DSH owner header deadline exceeded");
  if (caller?.aborted) throw stale();

  const expires = performance.now() + headerDeadlineMs;
  const transport = new AbortController();
  let rejectStopped!: (error: Error) => void;
  const stopped = new Promise<never>((_, reject) => { rejectStopped = reject; });
  const current = () => !transport.signal.aborted && !caller?.aborted && performance.now() < expires;
  const failure = () => caller?.aborted ? stale() : expired();

  function interrupt(error: Error): void {
    if (transport.signal.aborted) return;
    rejectStopped(error);
    transport.abort();
  }
  function admit(response: Response): Response {
    if (current()) return response;
    discardResponse(response);
    const error = failure();
    interrupt(error);
    throw error;
  }

  const onAbort = () => interrupt(stale());
  caller?.addEventListener("abort", onAbort, { once: true });
  const deadline = setTimeout(() => interrupt(failure()), headerDeadlineMs);

  try {
    const pending = (async () => {
      if (!current()) {
        const error = failure();
        interrupt(error);
        throw error;
      }
      return admit(await fetch(input, { ...init, signal: transport.signal }));
    })();
    return admit(await Promise.race([pending, stopped]));
  } finally {
    clearTimeout(deadline);
    caller?.removeEventListener("abort", onAbort);
    // A rejected native fetch can settle after the elapsed boundary before
    // the timer fires. Retire that transport too, without aborting its caller.
    if (!current() && !transport.signal.aborted) transport.abort();
  }
}

// The response boundary owns unread bodies. The bounded decoder owns its
// acquired reader, including cancellation before releasing the lock.
export async function consumeOwnerResponse<T>(
  response: Response, consume: () => Promise<T>,
): Promise<T> {
  try {
    return await consume();
  } finally {
    discardResponse(response);
  }
}

// DSH owns its independent text/byte limits and numeric wire policy, not the stream engine.
export async function readBoundedOwnerJSON(
  response: Response, maxTextLength: number, strictByteLimit?: number, signal?: AbortSignal,
  representation: "json" | "private-json" = "json",
): Promise<unknown> {
  try {
    return await readBoundedBody(response, {
      mode: "json", maxBytes: strictByteLimit ?? 3 * maxTextLength, timeoutMs: bodyDeadlineMs, signal: signal ?? null,
      allowEncoded: true, boundEncoded: true, discardUnacquired: representation === "json",
      admitHeaders(headers) {
        if (!Number.isSafeInteger(maxTextLength) || maxTextLength <= 0) throw new Error("Invalid DSH owner reply bounds");
        if (representation === "private-json" && headers.get("Cache-Control")?.toLowerCase() !== "no-store") throw new Error("Invalid DSH owner representation");
      },
    }, bytes => parseJSONDocument(decodeHTTPText(bytes, maxTextLength), (member, parent) =>
      member === "latitude" || member === "longitude" || (member === "distanceMetres" && parent === "evidence") ? "finite" : "integer"));
  } catch (error) {
    if (error instanceof HttpBodyError && error.kind === "bounds") throw new Error("Oversized DSH owner reply", { cause: error });
    throw error;
  }
}
