import * as dsh from "@bthwani/dsh";
import { readBoundedBody, readBoundedJSON } from "@bthwani/http-json";
import * as identity from "@bthwani/identity";
import { prepareMerchantAgreementDecision, readOwnedMerchantCommercialAgreementReview, recordIsolatedMerchantAgreementDecision, WltDecisionError, WltReadError } from "@bthwani/wlt";
import { confirmMerchantPublicVisibility } from "../../src/features/stores/merchant-public-link-proof.ts";

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
type Config = Readonly<{ browser: string; identity: string; dsh: string | null; wlt: string | null }>;
type Cookies = Readonly<{ access: string | null; refresh: string | null; actorId: string | null }>;
type Grant = Readonly<{ refreshToken: string; refreshExpiresAt: string }>;
type Session = identity.VerifiedIdentitySession;
type Data = Record<string, unknown>;
const path = "/api/admission";
function accessCookieName(target: Config) { return identity.isolatedIdentityCredentialKey(target.identity, "bthwani_merchant_admission"); }
function refreshCookieName(target: Config) { return accessCookieName(target) + ".refresh"; }
const headers = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" };
const json = (data: unknown, status = 200) => Response.json(data, { status, headers });
const failure = (code: string, status: number) => json({ code }, status);
const state = (enabled: boolean, session: Session | null, renewalRequired = false) => ({ enabled, session, renewalRequired });

function loopback(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname) &&
      Number(url.port) > 0 && raw === url.origin ? raw : null;
  } catch { return null; }
}
function config(): Config | null {
  if (process.env.BTHWANI_ISOLATED_TEST_MODE !== "true") return null;
  const origins = identity.isolatedIdentityBrowserOrigins(process.env.BTHWANI_ISOLATED_MERCHANT_WEB_ORIGIN,
    process.env.BTHWANI_ISOLATED_IDENTITY_ORIGIN);
  if (!origins) return null;
  const { browser, identity: owner } = origins;
  const dshOrigin = loopback(process.env.BTHWANI_ISOLATED_DSH_ORIGIN);
  const wltOrigin = loopback(process.env.BTHWANI_ISOLATED_WLT_ORIGIN);
  const ports = new Set([new URL(browser).port, new URL(owner).port]);
  const commerce = dshOrigin && !ports.has(new URL(dshOrigin).port) ? dshOrigin : null;
  if (commerce) ports.add(new URL(commerce).port);
  const finance = wltOrigin && !ports.has(new URL(wltOrigin).port) ? wltOrigin : null;
  return { browser, identity: owner, dsh: commerce, wlt: finance };
}
function trusted(request: Request, target: Config, method: Method): boolean {
  try {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");
    const host = request.headers.get("X-Forwarded-Host");
    const protocol = request.headers.get("X-Forwarded-Proto");
    return request.method === method && url.origin === target.browser && url.pathname === path && !url.hash &&
      request.headers.get("Host") === url.host && request.headers.get("Sec-Fetch-Site") === "same-origin" &&
      (method === "GET" ? origin === null || origin === target.browser : origin === target.browser) &&
      (host === null || host === url.host) && (protocol === null || protocol === "http") &&
      !["Forwarded", "Authorization", "X-Actor-Id", "X-Role", "X-Operator-Role"].some(name => request.headers.has(name));
  } catch { return false; }
}
// The header and bound cookies carry the same opaque actor representation.
// The decoded expectation never grants authority: current() checks Identity.
function decodeMerchantActor(encoded: string): string | null {
  try {
    const actor = decodeURIComponent(encoded);
    if (!identity.isIdentityActorId(actor) || encodeURIComponent(actor) !== encoded) return null;
    return actor;
  } catch {
    return null;
  }
}

/** One cookie per opaque credential, with its local origin/actor binding.
 * The binding is not authorization: Identity must confirm the same actor.
 * Preserve ambiguous legacy credentials without forwarding or clearing them.
 */
function boundCredential(value: string, target: Config): { token: string; actorId: string } | null {
  const fields = value.split("|");
  const [token, encodedOrigin, encodedActor] = fields;
  if (fields.length !== 3 || !identity.isIdentityCredential(token) || !encodedOrigin || !encodedActor) return null;
  try {
    const origin = decodeURIComponent(encodedOrigin);
    const actorId = decodeMerchantActor(encodedActor);
    if (origin !== target.identity || encodeURIComponent(origin) !== encodedOrigin || !actorId) return null;
    return { token, actorId };
  } catch { return null; }
}
function cookies(request: Request, target: Config): Cookies | null {
  const accessCookie = accessCookieName(target), refreshCookie = refreshCookieName(target);
  const raw = request.headers.get("Cookie") ?? "";
  if (raw.length > 8192) return null;
  const values = new Map<string, { token: string; actorId: string }>();
  for (const field of raw.split(";")) {
    const index = field.indexOf("=");
    const name = (index < 0 ? field : field.slice(0, index)).trim();
    if (name !== accessCookie && name !== refreshCookie) continue;
    const value = boundCredential(index < 0 ? "" : field.slice(index + 1).trim(), target);
    if (values.has(name) || !value) return null;
    values.set(name, value);
  }
  const access = values.get(accessCookie), refresh = values.get(refreshCookie);
  if (access && refresh && access.actorId !== refresh.actorId) return null;
  return { access: access?.token ?? null, refresh: refresh?.token ?? null, actorId: access?.actorId ?? refresh?.actorId ?? null };
}
function seconds(expiry: string) {
  return Math.max(0, Math.floor((Date.parse(expiry) - Date.now()) / 1000));
}
function cookie(name: string, value: string, lifetime: number) {
  return name + "=" + value + "; Path=" + path + "; HttpOnly; SameSite=Strict; Max-Age=" + lifetime;
}
function credentials(response: Response, target: Config, session?: Session, bearer = "", grant?: Grant) {
  const binding = target && session ? "|" + encodeURIComponent(target.identity) + "|" + encodeURIComponent(session.actorId) : "";
  response.headers.append("Set-Cookie", cookie(accessCookieName(target), bearer ? bearer + binding : "", session ? seconds(session.sessionExpiresAt) : 0));
  response.headers.append("Set-Cookie", cookie(refreshCookieName(target), grant ? grant.refreshToken + binding : "", grant ? seconds(grant.refreshExpiresAt) : 0));
  return response;
}
function sessionReceipt(target: Config, session: Session, bearer: string, grant: Grant, login: boolean) {
  if (seconds(session.sessionExpiresAt) <= 0 || seconds(grant.refreshExpiresAt) <= 0) throw new identity.IdentityClientError(502, "OPERATION_RESULT_UNKNOWN");
  return credentials(json(login ? { session } : state(true, session)), target, session, bearer, grant);
}
async function current(target: Config, bearer: string, signal: AbortSignal, actorId?: string | null) {
  const session = await identity.readVerifiedIdentitySession(target.identity, bearer, signal);
  if (session.role !== "merchant" || (actorId != null && session.actorId !== actorId)) {
    throw new identity.IdentityClientError(403, "FORBIDDEN");
  }
  signal.throwIfAborted();
  return session;
}
async function cleanup(target: Config, bearer: string, refresh?: string) {
  if (refresh) await identity.revokePersistentIdentitySession(target.identity, refresh, AbortSignal.timeout(2000)).catch(() => undefined);
  await identity.revokeVerifiedIdentitySession(target.identity, bearer, AbortSignal.timeout(2000)).catch(() => undefined);
}
function ownerFailure(error: unknown, writing: boolean) {
  if (error instanceof identity.IdentityClientError || error instanceof dsh.DshPublicError || error instanceof dsh.MerchantStandingError) {
    if (error.code === "OPERATION_RESULT_UNKNOWN") return failure(error.code, 503);
    if (error.status >= 400 && error.status < 500) {
      const response = failure(error.code, error.status);
      if (error instanceof identity.IdentityClientError && error.retryAfterSeconds !== undefined) {
        response.headers.set("Retry-After", String(error.retryAfterSeconds));
      }
      return response;
    }
  }
  if (error instanceof WltReadError && [401, 403].includes(error.status)) return failure("STORE_ACCESS_DENIED", error.status);
  if (error instanceof WltDecisionError && error.outcome !== "UNCONFIRMED" && error.status >= 400 && error.status < 500) {
    return failure(error.status === 409 ? "AGREEMENT_DECISION_CONFLICT" : "AGREEMENT_DECISION_REJECTED", error.status);
  }
  return failure(writing ? "OPERATION_RESULT_UNKNOWN" : "OWNER_UNAVAILABLE", 503);
}
function record(value: unknown): Data | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Data : null;
}
function exact(value: Data, keys: readonly string[]) {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}
async function noBody(request: Request) {
  // Expo can expose an empty Node request as a Fetch stream.
  try {
    return await readBoundedBody(request, {
      mode: "empty", maxBytes: 0, timeoutMs: 2000, signal: request.signal, canonicalEmptyLength: true,
    }, () => true);
  } catch {
    return false;
  }
}

async function observe(target: Config, saved: Cookies, signal: AbortSignal) {
  if (!saved.access) return json(state(true, null, Boolean(saved.refresh)));
  try {
    const session = await current(target, saved.access, signal, saved.actorId);
    return json(state(true, session, Boolean(saved.refresh) && seconds(session.sessionExpiresAt) <= 120));
  } catch (error) {
    if (identity.isIdentitySessionDenied(error)) return json(state(true, null, true));
    throw error;
  }
}
async function renew(target: Config, saved: Cookies, signal: AbortSignal) {
  let before: Session | null = null;
  if (saved.access) {
    try { before = await current(target, saved.access, signal, saved.actorId); }
    catch (error) { if (!identity.isIdentitySessionDenied(error)) throw error; }
  }
  if (!saved.refresh) return before ? json(state(true, before)) : credentials(json(state(true, null)), target);
  if (before && seconds(before.sessionExpiresAt) > 120) return json(state(true, before));
  signal.throwIfAborted();
  if (!saved.actorId) return failure("MERCHANT_CONTEXT_CHANGED", 409);
  let rotated: identity.RotatedIdentitySession;
  try { rotated = await identity.rotatePersistentIdentitySession(target.identity, saved.refresh, undefined, { actorId: saved.actorId, role: "merchant" }); }
  catch (error) {
    if (error instanceof identity.IdentityClientError && error.code === "SESSION_CONTEXT_CHANGED") return failure("MERCHANT_CONTEXT_CHANGED", 409);
    if (identity.isIdentitySessionDenied(error)) return credentials(json(state(true, null)), target);
    throw error;
  }
  try {
    const session = await current(target, rotated.accessToken, signal, saved.actorId);
    if (before && session.actorId !== before.actorId) throw new identity.IdentityClientError(403, "FORBIDDEN");
    return sessionReceipt(target, session, rotated.accessToken, rotated, false);
  } catch (error) {
    await cleanup(target, rotated.accessToken, rotated.refreshToken);
    return credentials(ownerFailure(error, true), target);
  }
}
async function sessionRequest(request: Request, method: Method, target: Config, saved: Cookies, signal: AbortSignal, expectedActorId?: string | null) {
  // GET is observational only. Rotation and revocation are explicit mutations.
  if (method === "GET") {
    if (!await noBody(request)) return failure("INVALID_REQUEST", 400);
    return observe(target, saved, signal);
  }
  if (method === "DELETE") {
    if (!await noBody(request) || expectedActorId === undefined) return failure("INVALID_REQUEST", 400);
    const { access, refresh, actorId } = saved;
    // A verified logout must be bound to the actual current Merchant. The
    // separate installed-recovery action cannot revoke a live verified actor.
    if (expectedActorId !== null && (!access || actorId !== expectedActorId)) {
      return failure("MERCHANT_CONTEXT_CHANGED", 409);
    }
    if (access) {
      try {
        const verified = await current(target, access, signal, actorId);
        if (expectedActorId === null || verified.actorId !== expectedActorId) return failure("MERCHANT_CONTEXT_CHANGED", 409);
      } catch (error) {
        if (expectedActorId !== null || !identity.isIdentitySessionDenied(error)) throw error;
      }
    }
    signal.throwIfAborted();
    // A local binding is an expectation, not authority over a refresh family.
    // Identity checks the role and actor atomically with family retirement.
    let familyEnded = false;
    if (refresh && actorId) {
      try {
        await identity.revokePersistentIdentitySession(target.identity, refresh, signal, { actorId, role: "merchant" });
        familyEnded = true;
      } catch (error) {
        if (error instanceof identity.IdentityClientError && error.code === "SESSION_CONTEXT_CHANGED") {
          return failure("MERCHANT_CONTEXT_CHANGED", 409);
        }
        if (!identity.isIdentitySessionDenied(error)) throw error;
      }
    }
    if (!familyEnded && access) await identity.confirmIdentityRevocation(() => identity.revokeVerifiedIdentitySession(target.identity, access, signal));
    return credentials(new Response(null, { status: 204, headers }), target);
  }
  if (method !== "POST") return failure("INVALID_REQUEST", 400);
  const input = record(await readBoundedJSON(request, { direction: "request", signal: request.signal, maxBytes: 512, timeoutMs: 2000 }));
  if (!input) return failure("INVALID_REQUEST", 400);
  if (exact(input, ["refresh"]) && input.refresh === true) return renew(target, saved, signal);
  if (saved.access || saved.refresh) return failure("SIGN_OUT_REQUIRED", 409);
  if (exact(input, ["phone"]) && typeof input.phone === "string") {
    return json({ ticket: await identity.issueCustomerPhoneChallenge(target.identity, input.phone, signal) }, 201);
  }
  if (!exact(input, ["ticket", "code"]) || typeof input.ticket !== "string" || typeof input.code !== "string") {
    return failure("INVALID_REQUEST", 400);
  }
  const issued = await identity.verifyMerchantAdmission(target.identity, input.ticket, input.code, signal);
  let grant: Grant | undefined;
  try {
    grant = await identity.establishPersistentIdentitySession(target.identity, issued.bearer, signal);
    signal.throwIfAborted();
    return sessionReceipt(target, issued.session, issued.bearer, grant, true);
  } catch (error) {
    await cleanup(target, issued.bearer, grant?.refreshToken);
    throw error;
  }
}

type Operation = "standing" | "options" | "register" | "receipt" | "availability" | "profile" |
  "catalog" | "draft" | "edit" | "inventory" | "history" | "employees" | "employee" |
  "hire" | "employeeCorrection" | "employeeHistory" | "agreement" | "agreementDecision" | "import" | "storefront";
function selection(q: URLSearchParams, method: Method): Operation | null {
  // Every admitted selector has an explicit shape. There is no arbitrary path,
  // external destination, method forwarding, or caller-supplied credential.
  const only = (...keys: string[]) => [...q.keys()].every(key => keys.includes(key) && q.getAll(key).length === 1);
  const id = (key: string) => dsh.isPublicId(q.get(key));
  const single = (key: string) => q.size === 1 && id(key);
  const limit = q.get("limit");
  const validLimit = limit === null || /^(?:[1-9]|[1-4][0-9]|50)$/u.test(limit);
  const cursor = q.get("cursor");
  if (method === "GET") {
    if (q.size === 1 && q.get("stores") === "mine") return "standing";
    if (q.size === 1 && q.get("registration") === "options") return "options";
    if (q.size === 1 && dsh.validMerchantRegistrationOperationID(q.get("registrationReceipt"))) return "receipt";
    if (single("inventory")) return "inventory";
    if (single("agreement")) return "agreement";
    if (id("storefront") && only("storefront", "offer", "variant") &&
        (q.size === 1 || (id("offer") && id("variant")))) return "storefront";
    const query = q.get("q"), status = q.get("status");
    if (id("catalog") && only("catalog", "cursor", "limit", "q", "status") && validLimit &&
      (cursor === null || dsh.isPublicId(cursor)) && (query === null || dsh.validMerchantCatalogSearch(query)) &&
      (status === null || dsh.validMerchantCatalogStatus(status))) return "catalog";
    if (id("draftHistory") && id("offer") && only("draftHistory", "offer", "limit", "beforeVersion") && validLimit) return "history";
    const beforeVersion = q.get("beforeVersion");
    if (id("employeeHistory") && dsh.isCompanyEmployeeId(q.get("employeeId")) && only("employeeHistory", "employeeId", "beforeVersion") &&
        (beforeVersion === null || /^[1-9][0-9]{0,15}$/u.test(beforeVersion) && Number.isSafeInteger(Number(beforeVersion)) && Number(beforeVersion) >= 2)) return "employeeHistory";
    if (id("employees") && only("employees", "employeeId", "cursor", "endState")) {
      const employee = q.get("employeeId"), end = q.get("endState");
      if (employee !== null) return q.size === 2 && dsh.isCompanyEmployeeId(employee) ? "employee" : null;
      if ((cursor === null || dsh.isCompanyEmployeeId(cursor)) && (end === null || dsh.validEmployeeEndState(end))) return "employees";
    }
  }
  if (method === "GET" || method === "PATCH") {
    if (single("profile")) return "profile";
    if (single("availability")) return "availability";
    if (method === "PATCH" && q.size === 2 && id("employees") && dsh.isCompanyEmployeeId(q.get("employeeId"))) return "employeeCorrection";
  }
  if (method === "POST") {
    if (single("agreement")) return "agreementDecision";
    if (q.size === 1 && q.get("registration") === "create") return "register";
    if (single("catalog")) return "draft";
    if (single("employees")) return "hire";
  }
  if (method === "PATCH" && q.size === 2 && id("catalog") && id("offer")) return "edit";
  if (method === "GET" || method === "PUT" || method === "PATCH") {
    const run = q.get("run"), offset = q.get("offset");
    if (id("catalogImport") && run !== null && /^[A-Za-z0-9._-]{8,128}$/u.test(run) &&
      only("catalogImport", "run", ...(method === "GET" ? ["offset"] : [])) &&
      (offset === null || (/^(?:0|[1-9][0-9]{0,3})$/u.test(offset) && Number(offset) <= 5000))) return "import";
  }
  return null;
}
const invalid = () => new dsh.DshPublicError(400, "INVALID_REQUEST");

async function ownerProjection(op: Operation, q: URLSearchParams, method: Method, target: Config,
  actor: string, bearer: string, body: Data | null, signal: AbortSignal): Promise<{ data: unknown; status: number }> {
  const ok = (data: unknown, status = 200) => ({ data, status });
  if (op === "agreement") {
    if (!target.wlt) throw new WltReadError(503);
    return ok({ agreement: { actorId: actor, review: await readOwnedMerchantCommercialAgreementReview(target.wlt, bearer, q.get("agreement")!, signal) } });
  }
  if (op === "agreementDecision") {
    if (!target.wlt) throw new WltDecisionError("NOT_SENT", 503);
    const command = prepareMerchantAgreementDecision(body);
    const receipt = await recordIsolatedMerchantAgreementDecision(target.wlt, bearer, q.get("agreement")!, command, signal);
    return ok({ actorId: actor, receipt });
  }
  if (!target.dsh) throw new dsh.DshPublicError(503, "OWNER_UNAVAILABLE");
  const origin = target.dsh;
  switch (op) {
    case "storefront": {
      const storeId = q.get("storefront");
      if (!storeId) throw invalid();
      const offerId = q.get("offer");
      const variantId = q.get("variant");
      await confirmMerchantPublicVisibility({
        actorId: actor, storeId, dshOrigin: origin,
        ...(offerId !== null && variantId !== null ? { offer: { id: offerId, variantId } } : {}),
      }, (id, actorId, requestSignal) => dsh.getMerchantStoreProfile(origin, id, actorId, bearer, requestSignal), signal);
      return ok({ actorId: actor, storeId, offerId, variantId });
    }
    case "standing": {
      const standing = await dsh.readMerchantDSHStanding(origin, bearer, signal);
      if (standing.actorId !== actor) throw new dsh.MerchantStandingError(502, "OWNER_RESPONSE_INVALID");
      return ok({ standing });
    }
    case "options": return ok({ options: await dsh.readMerchantRegistrationOptions(origin, bearer, signal) });
    case "receipt": return ok({ receipt: await dsh.readMerchantRegistrationReceipt(origin, bearer, q.get("registrationReceipt")!, signal) });
    case "register": {
      if (!body || !exact(body, ["storeRegistration"])) throw invalid();
      const registration = await dsh.registerMerchantStore(origin, bearer, dsh.prepareMerchantStoreRegistration(body.storeRegistration), signal);
      return ok({ registration }, registration.replay ? 200 : 201);
    }
    case "availability": {
      const store = q.get("availability")!;
      if (method === "GET") return ok({ availability: await dsh.getStoreOperationalAvailability(origin, store, bearer, signal) });
      if (!dsh.validStoreOperationalChange(body)) throw invalid();
      return ok(await dsh.updateStoreOperationalAvailability(origin, store, bearer, body, signal, actor));
    }
    case "profile": {
      const store = q.get("profile")!;
      if (method === "GET") return ok({ profile: await dsh.getMerchantStoreProfile(origin, store, actor, bearer, signal) });
      if (!dsh.validMerchantStoreProfileChange(body)) throw invalid();
      return ok(await dsh.changeMerchantStoreProfile(origin, store, actor, bearer, body, signal));
    }
    case "catalog": {
      const status = q.get("status");
      return ok({ catalog: await dsh.listMerchantCatalog(origin, q.get("catalog")!, actor, bearer, {
        signal, ...(q.has("limit") ? { limit: Number(q.get("limit")) } : {}),
        ...(q.has("cursor") ? { cursor: q.get("cursor")! } : {}),
        ...(q.has("q") ? { query: q.get("q")! } : {}),
        ...(dsh.validMerchantCatalogStatus(status) ? { status } : {}),
      }) });
    }
    case "draft":
    case "edit": {
      const store = q.get("catalog")!;
      if (op === "draft") {
        if (!body || !exact(body, ["operationId", "name", "priceYer", "stockUnits"]) ||
          !dsh.validMerchantCatalogDraft(body as dsh.MerchantCatalogDraftChange)) throw invalid();
        const draft = await dsh.createMerchantCatalogDraft(origin, store, bearer, body as dsh.MerchantCatalogDraftChange, signal);
        return ok({ draft }, draft.replay ? 200 : 201);
      }
      if (!body || !exact(body, ["operationId", "name", "priceYer", "stockUnits", "expectedVersion"]) ||
        !dsh.validMerchantCatalogDraftEdit(body as dsh.MerchantCatalogDraftEditChange)) throw invalid();
      return ok({ edit: await dsh.updateMerchantCatalogDraft(origin, store, q.get("offer")!, bearer, body as dsh.MerchantCatalogDraftEditChange, signal) });
    }
    case "inventory": return ok({ inventory: await dsh.readMerchantInventorySummary(origin, q.get("inventory")!, actor, bearer, signal) });
    case "history": return ok({ draftHistory: await dsh.readMerchantCatalogDraftHistory(origin, q.get("draftHistory")!, q.get("offer")!, actor, bearer, {
      signal, limit: q.has("limit") ? Number(q.get("limit")) : 20,
      ...(q.has("beforeVersion") ? { beforeVersion: q.get("beforeVersion")! } : {}),
    }) });
    case "employees": {
      const storeId = q.get("employees")!, end = q.get("endState");
      const page = await dsh.listMerchantEmployees(origin, bearer, storeId, q.get("cursor") ?? undefined, signal, dsh.validEmployeeEndState(end) ? end : undefined);
      return ok({ employees: { actorId: actor, storeId, page } });
    }
    case "employee": {
      const storeId = q.get("employees")!, id = q.get("employeeId")!;
      const employee = await dsh.getMerchantEmployee(origin, bearer, storeId, id, signal);
      const audit = await dsh.getMerchantEmployeeRegistrationAudit(origin, bearer, storeId, id, signal);
      return ok({ employees: { actorId: actor, storeId, detail: { employee, audit } } });
    }
    case "employeeCorrection": {
      const storeId = q.get("employees")!, id = q.get("employeeId")!;
      const event = await dsh.changeMerchantEmployeeProfile(origin, bearer, storeId, id, actor, dsh.normalizeEmployeeProfileChange(body), signal);
      return ok({ employee: { actorId: actor, storeId, event } });
    }
    case "employeeHistory": {
      const storeId = q.get("employeeHistory")!, id = q.get("employeeId")!;
      const history = await dsh.listMerchantEmployeeProfileChanges(origin, bearer, storeId, id, q.has("beforeVersion") ? Number(q.get("beforeVersion")) : undefined, signal);
      return ok({ employees: { actorId: actor, storeId, history } });
    }
    case "hire": {
      if (!dsh.validEmployeeRegistration(body)) throw invalid();
      const storeId = q.get("employees")!;
      return ok({ employee: { actorId: actor, storeId, id: await dsh.registerMerchantEmployee(origin, bearer, storeId, body, signal) } });
    }
    case "import": {
      if (method !== "GET" && method !== "PUT" && method !== "PATCH") throw invalid();
      if (method === "PUT" && !dsh.validMerchantCatalogImportChange(body)) throw invalid();
      return ok({ catalogImport: await dsh.merchantCatalogImport(origin, actor, q.get("catalogImport")!, q.get("run")!, bearer,
        method, signal, dsh.validMerchantCatalogImportChange(body) ? body : undefined, Number(q.get("offset") ?? 0)) });
    }
  }
}

async function serve(request: Request, method: Method): Promise<Response> {
  const url = new URL(request.url);
  const q = url.searchParams;
  const target = config();
  if (!target) return method === "GET" && q.size === 0 ? json(state(false, null)) : failure("OWNER_UNAVAILABLE", 503);
  if (!trusted(request, target, method)) return failure("FORBIDDEN", 403);
  try { decodeURIComponent(url.search); } catch { return failure("INVALID_REQUEST", 400); }
  const saved = cookies(request, target);
  if (!saved) return failure(q.size === 0 || (method === "DELETE" && url.search === "?recovery=installed") ? "SESSION_BINDING_UNVERIFIED" : "INVALID_REQUEST", 400);
  const writing = method !== "GET";
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(writing ? 15000 : 10000)]);
  try {
    if (method === "DELETE") {
      const encoded = request.headers.get("X-Merchant-Context");
      if (url.search === "?recovery=installed" && encoded === null) {
        return await sessionRequest(request, method, target, saved, signal, null);
      }
      const actor = q.size === 0 && encoded !== null ? decodeMerchantActor(encoded) : null;
      if (!actor) return failure("INVALID_REQUEST", 400);
      return await sessionRequest(request, method, target, saved, signal, actor);
    }
    if (q.size === 0) {
      if (request.headers.has("X-Merchant-Context")) return failure("INVALID_REQUEST", 400);
      return await sessionRequest(request, method, target, saved, signal);
    }
    const op = selection(q, method);
    if (!op) return failure("INVALID_REQUEST", 400);
    const encodedActor = request.headers.get("X-Merchant-Context");
    if (!saved.access) return failure("UNAUTHORIZED", 401);
    if (!encodedActor) return failure("MERCHANT_CONTEXT_CHANGED", 403);
    const actor = decodeMerchantActor(encodedActor);
    if (!actor) return failure("INVALID_REQUEST", 400);
    const withoutBody = method === "GET" || (op === "import" && method === "PATCH");
    if (withoutBody && !await noBody(request)) return failure("INVALID_REQUEST", 400);
    const body = withoutBody ? null : record(await readBoundedJSON(request, { direction: "request", signal: request.signal, maxBytes: op === "import" ? 8 * 1024 * 1024 : 16 * 1024, timeoutMs: 2000 }));
    if (!withoutBody && !body) return failure("INVALID_REQUEST", 400);
    const session = await current(target, saved.access, signal, saved.actorId);
    if (session.actorId !== actor) return failure("MERCHANT_CONTEXT_CHANGED", 403);
    const initialExpiry = identity.identitySessionExpiryMilliseconds(session.sessionExpiresAt);
    if (initialExpiry === null || initialExpiry <= Date.now()) return failure("UNAUTHORIZED", 401);
    signal.throwIfAborted();
    // Both success and refusal belong to the same actor, bearer and original
    // authority lifetime. The current owner must confirm before disclosure.
    let outcome: { ok: true; value: Awaited<ReturnType<typeof ownerProjection>> } | { ok: false; error: unknown };
    try {
      outcome = { ok: true, value: await ownerProjection(op, q, method, target, actor, saved.access, body, signal) };
    } catch (error) {
      outcome = { ok: false, error };
    }
    try {
      const after = await current(target, saved.access, signal, saved.actorId);
      if (after.actorId !== actor) throw new identity.IdentityClientError(403, "FORBIDDEN");
      const latestExpiry = identity.identitySessionExpiryMilliseconds(after.sessionExpiresAt);
      signal.throwIfAborted();
      if (latestExpiry === null || Math.min(initialExpiry, latestExpiry) <= Date.now()) {
        throw new identity.IdentityClientError(401, "UNAUTHORIZED");
      }
    } catch (error) {
      if (writing) return failure("OPERATION_RESULT_UNKNOWN", 503);
      throw error;
    }
    if (!outcome.ok) throw outcome.error;
    return json(outcome.value.data, outcome.value.status);
  } catch (error) { return ownerFailure(error, writing); }
}
export const GET = (request: Request) => serve(request, "GET");
export const POST = (request: Request) => serve(request, "POST");
export const PUT = (request: Request) => serve(request, "PUT");
export const PATCH = (request: Request) => serve(request, "PATCH");
export const DELETE = (request: Request) => serve(request, "DELETE");
