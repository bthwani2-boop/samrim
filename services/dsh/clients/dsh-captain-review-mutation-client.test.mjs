import assert from "node:assert/strict";
import { test } from "node:test";
import * as sdk from "./index.ts";

const base = "http://127.0.0.1:3202";
const bearer = "A".repeat(43);
const actorId = "captain-a";
const change = { status: "APPROVED", expectedVersion: 2, operationId: "op-captain-12345", reason: "Reviewed documents" };
const standing = { actorId, status: "APPROVED", version: 3 };
const ownerJSON = (body, options = {}) => Response.json(body, {
  ...options, headers: { "Cache-Control": "no-store", ...options.headers },
});

async function withFetch(callback, run) {
  const previous = globalThis.fetch;
  globalThis.fetch = callback;
  try { return await run(); } finally { globalThis.fetch = previous; }
}

const rejects = (run, status, code) => assert.rejects(run,
  error => error instanceof sdk.DshPublicError && error.status === status && error.code === code);

test("Captain review mutation forwards exact versioned decision to DSH with current bearer", async () => {
  const abort = new AbortController();
  await withFetch(async (url, options) => {
    const target = new URL(url);
    assert.equal(target.origin, base);
    assert.equal(target.pathname, "/v1/operators/captains/captain-a/standing");
    assert.equal(options.method, "PATCH");
    assert.equal(options.credentials, "omit");
    assert.equal(options.cache, "no-store");
    assert.equal(options.redirect, "error");
    assert.equal(options.headers.Authorization, `Bearer ${bearer}`);
    assert.equal(options.headers["Content-Type"], "application/json");
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(options.signal.aborted, false);
    assert.deepEqual(JSON.parse(options.body), change);
    return ownerJSON(standing);
  }, async () => assert.deepEqual(
    await sdk.changeOperatorCaptainStanding(base, actorId, bearer, change, abort.signal), standing));
});

test("Captain review mutation refuses invalid actor, status, version, operation key or audit reason without network", async () => {
  let calls = 0;
  await withFetch(async () => { calls++; return ownerJSON(standing); }, async () => {
    for (const [actor, payload] of [
      ["../captain", change],
      [actorId, { ...change, status: "PENDING" }],
      [actorId, { ...change, expectedVersion: 0 }],
      [actorId, { ...change, expectedVersion: 1.5 }],
      [actorId, { ...change, expectedVersion: Number.MAX_SAFE_INTEGER }],
      [actorId, { ...change, expectedVersion: Number.MAX_SAFE_INTEGER - 2 }],
      [actorId, { ...change, status: "SUSPENDED", expectedVersion: Number.MAX_SAFE_INTEGER - 1 }],
      [actorId, { ...change, operationId: 12345678 }],
      [actorId, { ...change, operationId: ["op-captain-12345"] }],
      [actorId, { ...change, operationId: { toString: "op-captain-12345" } }],
      [actorId, { ...change, operationId: "short" }],
      [actorId, { ...change, operationId: "a".repeat(129) }],
      [actorId, { ...change, reason: "" }],
      [actorId, { ...change, reason: " x" }],
      [actorId, { ...change, reason: "x".repeat(301) }],
    ]) {
      await rejects(() => sdk.changeOperatorCaptainStanding(base, actor, bearer, payload), 400, "INVALID_REQUEST");
    }
  });
  assert.equal(calls, 0);
});

test("Captain review mutation treats uncertain owner replies as unknown outcomes, never success", async () => {
  for (const result of [
    { ...standing, actorId: "another" },
    { ...standing, reason: "sensitive" },
    { ...standing, version: 0 },
    { ...standing, status: "WRONG" },
  ]) {
    await withFetch(async () => ownerJSON(result), () =>
      rejects(() => sdk.changeOperatorCaptainStanding(base, actorId, bearer, change), 502, "OPERATION_RESULT_UNKNOWN"));
  }
  await withFetch(async () => { throw new TypeError("Connection lost after submission"); }, () =>
    rejects(() => sdk.changeOperatorCaptainStanding(base, actorId, bearer, change), 0, "OPERATION_RESULT_UNKNOWN"));
  await withFetch(async () => ownerJSON({ error: "retry" }, { status: 503 }), () =>
    rejects(() => sdk.changeOperatorCaptainStanding(base, actorId, bearer, change), 503, "OPERATION_RESULT_UNKNOWN"));
});

test("Captain review mutation surfaces owner conflict without mutating or retrying itself", async () => {
  let calls = 0;
  await withFetch(async () => {
    calls++;
    return ownerJSON({ error: "CAPTAIN_STANDING_VERSION_CONFLICT" }, { status: 409 });
  }, async () => rejects(() => sdk.changeOperatorCaptainStanding(base, actorId, bearer, change),
    409, "CAPTAIN_STANDING_VERSION_CONFLICT"));
  assert.equal(calls, 1);
});

test("Captain command snapshot rejects accessors before dispatch", async () => {
  let reads = 0;
  let calls = 0;
  const payload = { ...change, get status() { return ++reads === 1 ? "APPROVED" : "REVOKED"; } };
  await withFetch(async () => { calls++; return ownerJSON(standing); }, async () => {
    await rejects(() => sdk.changeOperatorCaptainStanding(base, actorId, bearer, payload), 400, "INVALID_REQUEST");
  });
  assert.equal(reads, 0);
  assert.equal(calls, 0);
});

test("Captain pre-aborted queue and detail selectors do not dispatch", async () => {
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  await withFetch(async () => { calls++; return ownerJSON(standing); }, async () => {
    await rejects(() => sdk.listOperatorCaptainStandings(base, bearer, { signal: controller.signal }), 0, "OWNER_RESPONSE_STALE");
    await rejects(() => sdk.getOperatorCaptainStanding(base, actorId, bearer, controller.signal), 0, "OWNER_RESPONSE_STALE");
  });
  assert.equal(calls, 0);
});

test("Captain page admission rejects invalid cursor and row status before returning data", () => {
  const valid = { items: [standing] };
  assert.equal(sdk.operatorCaptainStandingPageFrom(valid, "APPROVED", 1, "invalid"), undefined);
  assert.equal(sdk.operatorCaptainStandingPageFrom({ ...valid, nextCursor: 123 }, "APPROVED", 1), undefined);
  assert.equal(sdk.operatorCaptainStandingPageFrom({ items: [null] }, "APPROVED", 1), undefined);
  assert.equal(sdk.operatorCaptainStandingFrom({ ...standing, version: "3" }), undefined);
});

test("Captain standing preserves the final exact suspension and revocation revisions", async () => {
  const max = Number.MAX_SAFE_INTEGER;
  const suspended = { ...change, status: "SUSPENDED", expectedVersion: max - 2 };
  const revoked = { ...change, status: "REVOKED", expectedVersion: max - 1 };
  for (const payload of [suspended, revoked]) {
    const result = { actorId, status: payload.status, version: payload.expectedVersion + 1 };
    await withFetch(async () => ownerJSON(result), async () =>
      assert.deepEqual(await sdk.changeOperatorCaptainStanding(base, actorId, bearer, payload), result));
  }
  assert.equal(sdk.operatorCaptainStandingFrom({ actorId, status: "APPROVED", version: max - 1 }), undefined);
  assert.equal(sdk.operatorCaptainStandingFrom({ actorId, status: "SUSPENDED", version: max }), undefined);
  assert.deepEqual(sdk.operatorCaptainStandingFrom({ actorId, status: "REVOKED", version: max }), { actorId, status: "REVOKED", version: max });
});
