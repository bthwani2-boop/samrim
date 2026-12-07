import assert from "node:assert/strict";
import { test } from "node:test";
import * as sdk from "./index.ts";

const base = "http://127.0.0.1:3202";
const bearer = "A".repeat(43);
const standing = { actorId: "captain-a", status: "PENDING", version: 2 };
const firstCursor = Buffer.from("PENDING\ncaptain-0").toString("base64url");
const nextCursor = Buffer.from("PENDING\ncaptain-b").toString("base64url");
const json = (body, status = 200) => Response.json(body, {
  status, headers: { "Cache-Control": "no-store" },
});
const rejects = (operation, status, code) => assert.rejects(operation,
  error => error instanceof sdk.DshPublicError && error.status === status && error.code === code);
async function withFetch(callback, run) {
  const previous = globalThis.fetch; globalThis.fetch = callback;
  try { return await run(); } finally { globalThis.fetch = previous; }
}

test("Operator Captain queue uses only the current bearer and fixed bounded owner read", async () => {
  assert.equal(typeof sdk.listOperatorCaptainStandings, "function");
  const controller = new AbortController();
  await withFetch(async (url, options) => {
    const target = new URL(url);
    assert.equal(target.origin, base);
    assert.equal(target.pathname, "/v1/operators/captains");
    assert.deepEqual([...target.searchParams], [["status", "PENDING"], ["limit", "2"], ["cursor", firstCursor]]);
    assert.equal(options.method, "GET"); assert.equal(options.headers.Authorization, `Bearer ${bearer}`);
    assert.equal(options.credentials, "omit"); assert.equal(options.cache, "no-store"); assert.equal(options.redirect, "error");
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(options.signal.aborted, false);
    return json({ items: [standing, { ...standing, actorId: "captain-b" }], nextCursor: nextCursor });
  }, async () => assert.deepEqual(await sdk.listOperatorCaptainStandings(base, bearer,
    { status: "PENDING", limit: 2, cursor: firstCursor, signal: controller.signal }), { items: [standing, { ...standing, actorId: "captain-b" }], nextCursor: nextCursor }));
});

test("Captain queue validates filters, limit and opaque cursor before any owner request", async () => {
  let calls = 0;
  await withFetch(async () => { calls++; return json({ items: [] }); }, async () => {
    for (const options of [{ status: "pending" }, { status: "ALL" }, { limit: 0 }, { limit: 51 }, { limit: 1.5 },
      { cursor: "" }, { cursor: "a".repeat(513) }, { cursor: "../private" }, { cursor: "é" }]) {
      await rejects(() => sdk.listOperatorCaptainStandings(base, bearer, options), 400, "INVALID_REQUEST");
    }
  });
  assert.equal(calls, 0);
});

test("Captain detail preserves the selected actor including valid UTF-8 IDs", async () => {
  for (const actorId of ["captain-a", "ت".repeat(64), "😀".repeat(32)]) {
    await withFetch(async url => {
      assert.equal(new URL(url).pathname, `/v1/operators/captains/${encodeURIComponent(actorId)}/standing`);
      return json({ ...standing, actorId });
    }, async () => assert.equal((await sdk.getOperatorCaptainStanding(base, actorId, bearer)).actorId, actorId));
  }
});

test("Captain detail rejects traversal, invalid Unicode and actor IDs exceeding 128 UTF-8 bytes", async () => {
  let calls = 0;
  await withFetch(async () => { calls++; return json(standing); }, async () => {
    for (const actorId of ["", ".", "..", "a/b", "a\\b", " a", "a ", "a\u0000b", "a\nb", "\ud800", "ت".repeat(65), "😀".repeat(33)]) {
      await rejects(() => sdk.getOperatorCaptainStanding(base, actorId, bearer), 400, "INVALID_REQUEST");
    }
  });
  assert.equal(calls, 0);
});

test("Captain queue and detail reject owner privacy leaks, scope mismatches and malformed versions", async () => {
  for (const item of [{ ...standing, phone: "private" }, { ...standing, reason: "private" },
    { ...standing, status: "APPROVED" }, { ...standing, version: 0 }, { ...standing, version: Number.MAX_SAFE_INTEGER + 1 },
    { ...standing, actorId: ".." }]) {
    await withFetch(async () => json({ items: [item] }), () => rejects(
      () => sdk.listOperatorCaptainStandings(base, bearer, { status: "PENDING" }), 502, "OWNER_RESPONSE_INVALID"));
  }
  for (const page of [{ items: [standing, standing] }, { items: [], nextCursor: "" },
    { items: Array.from({ length: 21 }, (_, index) => ({ ...standing, actorId: `captain-${index}` })) },
    { items: [], privateNote: "secret" }]) {
    await withFetch(async () => json(page), () => rejects(
      () => sdk.listOperatorCaptainStandings(base, bearer), 502, "OWNER_RESPONSE_INVALID"));
  }
  await withFetch(async () => json({ ...standing, actorId: "captain-b" }), () => rejects(
    () => sdk.getOperatorCaptainStanding(base, standing.actorId, bearer), 502, "OWNER_RESPONSE_INVALID"));
  await withFetch(async () => json({ ...standing, privateAudit: "x" }), () => rejects(
    () => sdk.getOperatorCaptainStanding(base, standing.actorId, bearer), 502, "OWNER_RESPONSE_INVALID"));
});

test("Captain owner failures preserve their fixed contract codes and never echo owner details", async () => {
  for (const [status, code] of [[401, "UNAUTHORIZED"], [403, "FORBIDDEN"], [404, "NOT_FOUND"], [503, "OWNER_UNAVAILABLE"]]) {
    await withFetch(async () => json({ error: code }, status), () => rejects(
      () => sdk.getOperatorCaptainStanding(base, standing.actorId, bearer), status, code));
    await withFetch(async () => json({ error: code, detail: "private" }, status), () => rejects(
      () => sdk.getOperatorCaptainStanding(base, standing.actorId, bearer), status >= 500 ? 503 : 502,
      status >= 500 ? "OWNER_UNAVAILABLE" : "OWNER_RESPONSE_INVALID"));
  }
});

test("oversized Captain readback and cancelled late responses fail closed", async () => {
  await withFetch(async () => json({ items: [], padding: "x".repeat(32769) }), () => rejects(
    () => sdk.listOperatorCaptainStandings(base, bearer), 502, "OWNER_RESPONSE_INVALID"));
  const controller = new AbortController();
  await withFetch(async () => { controller.abort(); return json({ items: [standing] }); }, () => rejects(
    () => sdk.listOperatorCaptainStandings(base, bearer, { signal: controller.signal }), 0, "OWNER_RESPONSE_STALE"));
});

test("Captain queue refuses short, repeated and unordered continuations", async () => {
  const b = { ...standing, actorId: "captain-b" };
  for (const page of [
    { items: [], nextCursor: "later" },
    { items: [standing], nextCursor: "later" },
    { items: [standing, b], nextCursor: firstCursor },
    { items: [b, standing] },
  ]) {
    await withFetch(async () => json(page), () => rejects(
      () => sdk.listOperatorCaptainStandings(base, bearer, { limit: 2, cursor: firstCursor }), 502, "OWNER_RESPONSE_INVALID"));
  }
});

test("Captain pages use UTF-8 ordering, including prefix and supplementary characters", async () => {
  const items = ["a", "aa", "z", "ت", "\uE000", "😀"].map(actorId => ({ ...standing, actorId }));
  await withFetch(async () => json({ items }), async () => assert.deepEqual(
    await sdk.listOperatorCaptainStandings(base, bearer, { limit: 6 }), { items }));
  for (const pair of [[items[1], items[0]], [items[5], items[4]], [items[0], items[0]]]) {
    await withFetch(async () => json({ items: pair }), () => rejects(
      () => sdk.listOperatorCaptainStandings(base, bearer), 502, "OWNER_RESPONSE_INVALID"));
  }
});

test("Captain queue rejects a foreign filter, invalid UTF-8, and noncanonical cursor before transport", async () => {
  const cursor = (status, actor) => Buffer.from(status + "\n" + actor).toString("base64url");
  let calls = 0;
  await withFetch(async () => { calls++; return json({ items: [] }); }, async () => {
    for (const value of [cursor("APPROVED", "captain-a"), cursor("PENDING", "../private"),
      cursor("PENDING", ""), cursor("PENDING", "a\nb"), Buffer.from([255, 254]).toString("base64url"),
      cursor("PENDING", "captain-a") + "=", "next-page"]) {
      await rejects(() => sdk.listOperatorCaptainStandings(base, bearer, { status: "PENDING", cursor: value }), 400, "INVALID_REQUEST");
    }
  });
  assert.equal(calls, 0);
});

test("Captain continuation is bound to the exact last row and the input cursor is exclusive", async () => {
  const cursor = (status, actor) => Buffer.from(status + "\n" + actor).toString("base64url");
  const a = { ...standing, actorId: "captain-a" };
  const b = { ...standing, actorId: "captain-b" };
  const c = { ...standing, actorId: "captain-c" };
  const after = cursor("PENDING", a.actorId);
  for (const page of [
    { items: [a, b] },
    { items: [b, c], nextCursor: cursor("APPROVED", c.actorId) },
    { items: [b, c], nextCursor: cursor("PENDING", b.actorId) },
    { items: [b, c], nextCursor: cursor("PENDING", "captain-z") },
    { items: [b, c], nextCursor: "not-an-owner-cursor" },
  ]) {
    await withFetch(async () => json(page), () => rejects(
      () => sdk.listOperatorCaptainStandings(base, bearer, { limit: 2, cursor: after }), 502, "OWNER_RESPONSE_INVALID"));
  }
  const valid = { items: [b, c], nextCursor: cursor("PENDING", c.actorId) };
  await withFetch(async () => json(valid), async () => assert.deepEqual(
    await sdk.listOperatorCaptainStandings(base, bearer, { limit: 2, cursor: after }), valid));
});

test("browser Captain standing uses the exact DSH grant and discards replaced-family and denied receipts", async t => {
  const prior = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://captain.bthwani.localhost:8083" } });
  t.after(() => prior ? Object.defineProperty(globalThis, "location", prior) : Reflect.deleteProperty(globalThis, "location"));
  const identity = "http://identity.bthwani.localhost:3211";
  const dsh = "http://dsh.bthwani.localhost:3212";
  const familyId = "12345678-1234-4234-8234-123456789abc";
  const session = { actorId: "captain-a", role: "captain", sessionExpiresAt: new Date(Date.now() + 60_000).toISOString() };
  const receipt = { actorId: session.actorId, status: "APPROVED", version: 3 };
  const grant = Buffer.alloc(68, 7).toString("base64url");
  const signal = new AbortController().signal;
  for (const mode of ["approved", "replaced", "revoked", "foreign", "denied", "renewal", "renewal-denied"]) {
    let calls = 0;
    await withFetch(async (url, init) => {
      calls++;
      if (url === identity + "/v1/browser/sessions/current") {
        assert.equal(init.credentials, "include");
        return json({ enabled: true, renewalRequired: calls === 4 && (mode === "renewal" || mode === "renewal-denied"),
          session: calls === 4 && mode === "revoked" ? null : session,
          familyId: calls === 4 && mode === "revoked" ? null :
            calls === 4 && mode === "replaced" ? "12345678-1234-4234-8234-123456789abd" : familyId });
      }
      if (url === identity + "/v1/browser/sessions/owner-grant") {
        assert.equal(init.headers["X-Bthwani-Owner-Operation"], "getCurrentCaptainStanding");
        assert.equal(init.headers["X-Session-Context"], "captain:" + session.actorId + ":" + familyId);
        return json({ grant, expiresAt: new Date(Date.now() + 15_000).toISOString() });
      }
      assert.equal(url, dsh + "/v1/captains/me/standing");
      assert.equal(init.credentials, "omit");
      assert.equal(init.headers.Authorization, "Bearer " + grant);
      return mode === "denied" || mode === "renewal-denied" ? json({ error: "CAPTAIN_NOT_ELIGIBLE" }, 403)
        : json(mode === "foreign" ? { ...receipt, actorId: "captain-b" } : receipt);
    }, async () => {
      const read = () => sdk.readBrowserCaptainStanding(identity, dsh, { ...session, familyId }, signal);
      if (mode === "approved") assert.deepEqual(await read(), { value: receipt, expiresAt: Date.parse(session.sessionExpiresAt) });
      else await assert.rejects(read, { code: { replaced: "SESSION_CONTEXT_CHANGED", revoked: "UNAUTHORIZED", foreign: "OWNER_RESPONSE_INVALID", denied: "CAPTAIN_NOT_ELIGIBLE", renewal: "UNAUTHORIZED", "renewal-denied": "UNAUTHORIZED" }[mode] });
    });
    assert.equal(calls, 4);
  }
});
