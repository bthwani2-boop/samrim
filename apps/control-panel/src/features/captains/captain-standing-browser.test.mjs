import assert from "node:assert/strict";
import { test } from "node:test";
import { createBrowserCaptainReview, dshDevelopmentBrowserOrigin, operatorCaptainStandingFrom } from "@bthwani/dsh";
import { identityDevelopmentBrowserOrigin } from "@bthwani/identity";
import { dshCommandLifetime } from "../command-recovery/dsh-command-settlement.ts";
import { captainProfilePath, captainStandingRecovery, submitCaptainStanding as submitStanding } from "./captain-standing-browser.ts";

const actor = "captain-1";

import { mockDsh, session } from "../../../tests/operator-browser-fixture.mjs";

const operator = "operator-1";
const cursor = Buffer.from("PENDING\ncaptain-0").toString("base64url");
const row = { actorId: actor, status: "PENDING", version: 1 };
const change = { status: "APPROVED", expectedVersion: 1, operationId: "operation-1234", reason: "Review verified" };
const signal = () => new AbortController().signal;
const reply = (value, status = 200, headers = {}) => new Response(JSON.stringify(value), {
  status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
});
const page = (items = [row], nextCursor) => ({ items, ...(nextCursor === undefined ? {} : { nextCursor }) });
const receipt = { ...row, status: "APPROVED", version: 2 };
// Exercise the original SDK with explicit fixture selectors and binding.
const listFixture = async (status, cursor, session, signal) =>
  (await createBrowserCaptainReview(identityDevelopmentBrowserOrigin, dshDevelopmentBrowserOrigin, session)
    .list(signal, { status, limit: 20, ...(cursor === undefined ? {} : { cursor }) })).value;
const detailFixture = async (actor, session, signal) =>
  (await createBrowserCaptainReview(identityDevelopmentBrowserOrigin, dshDevelopmentBrowserOrigin, session).detail(signal, actor)).value;
const read = bound => listFixture("PENDING", undefined, bound, signal());
const submitCaptainStanding = (actorId, bound, change, signal) => submitStanding(actorId, bound, change, dshCommandLifetime("captain-standing", bound, signal));
const submit = bound => submitCaptainStanding(actor, bound, change, signal());

test("captain command recovery preserves original generation and refuses unverified persistence", () => {
  const values = new Map();
  const storage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) };
  const open = () => captainStandingRecovery(operator, actor);
  assert.deepEqual(open().retain(storage, change), change);
  assert.deepEqual(open().read(storage), change);
  assert.equal(captainStandingRecovery("another-operator", actor).read(storage), null);
  assert.equal(captainStandingRecovery(operator, "another-captain").read(storage), null);
  assert.throws(() => open().retain(storage, { ...change, operationId: "operation-5678" }));
  assert.throws(() => open().clear({ ...storage, removeItem() {} }, change), /UNCONFIRMED/);
  assert.deepEqual(open().read(storage), change);
  open().clear(storage, change);
  assert.equal(open().read(storage), null);
  assert.throws(() => open().retain({ ...storage, setItem() {} }, change), /UNCONFIRMED/);
  assert.throws(() => open().retain(storage, { ...change, expectedVersion: 0 }));
});

test("canonical list and detail are bound to the server actor", async t => {
  const bound = session(operator);
  const fetch = mockDsh(t, bound, async (path, init) => {
    assert.equal(init.method, "GET");
    assert.equal(init.credentials, "omit");
    assert.equal(init.redirect, "error");
    assert.equal(init.cache, "no-store");
    if (path === dshDevelopmentBrowserOrigin + "/v1/operators/captains/captain-1/standing") return reply(row);
    assert.equal(path, `http://dsh.bthwani.localhost:3212/v1/operators/captains?status=PENDING&limit=20&cursor=${cursor}`);
    return reply(page([]));
  });
  assert.deepEqual(await listFixture("PENDING", cursor, bound, signal()), page([]));
  assert.deepEqual(await detailFixture(actor, bound, signal()), row);
  assert.equal(fetch.mock.callCount(), 2);
});
test("rejects private representation and projection violations", async t => {
  const bound = session(operator);
  const responses = [
    () => reply(page(), 200, { "Cache-Control": "private, max-age=60" }),
    () => reply(page(), 201),
    () => reply(page([{...row,actorId:""}])),
    () => reply(page(), 200, { "Content-Type": "text/plain" }),
    () => new Response(Uint8Array.of(255), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } }),
    () => reply("x".repeat(40000)),
    () => reply(page([{ ...row, status: "APPROVED" }])),
    () => reply(page([row, row])),
    () => reply({ ...page(), extra: 1 }),
    () => reply(page([], "!")),
    () => reply(page(Array.from({ length: 21 }, (_, n) => ({ ...row, actorId: "captain-" + n })))),
  ];
  const fetch = mockDsh(t, bound, async () => responses.shift()());
  for (let n = responses.length; n > 0; n--) await assert.rejects(read(bound));
  assert.equal(fetch.mock.callCount(), 11);
});
test("rejects wrong detail, repeated cursor and invalid request selectors", async t => {
  const bound = session(operator);
  const fetch = mockDsh(t, bound, async path =>
    path.includes("standing") ? reply({ ...row, actorId: "other" }) : reply(page(Array.from({ length: 20 }, (_, n) => ({ ...row, actorId: "captain-" + String(n).padStart(2, "0") })), cursor)));
  await assert.rejects(detailFixture(actor, bound, signal()));
  await assert.rejects(listFixture("PENDING", cursor, bound, signal()));
  await assert.rejects(detailFixture("", bound, signal()));
  await assert.rejects(listFixture("UNKNOWN", undefined, bound, signal()));
  await assert.rejects(listFixture("PENDING", "!", bound, signal()));
  await assert.rejects(listFixture("PENDING", undefined, session(""), signal()));
  await assert.rejects(listFixture("PENDING", undefined, session("\ud800"), signal()));
  assert.equal(fetch.mock.callCount(), 2);
});
test("canonical projection rejects malformed and foreign fields", () => {
  assert.deepEqual(operatorCaptainStandingFrom(row), row);
  for (const value of [null, [], { ...row, actorId: "" }, { ...row, extra: 1 }, { ...row, version: -1 }]) {
    assert.equal(operatorCaptainStandingFrom(value), undefined);
  }
});
test("mutation dispatches the exact immutable command and confirms its receipt", async t => {
  const bound = session(operator);
  const draft = { ...change };
  const fetch = mockDsh(t, bound, async (path, init) => {
    assert.equal(path, dshDevelopmentBrowserOrigin + "/v1/operators/captains/captain-1/standing");
    assert.equal(init.method, "PATCH");
    assert.equal(init.headers["Content-Type"], "application/json");
    assert.deepEqual(JSON.parse(init.body), change);
    draft.status = "REVOKED";
    return reply(receipt);
  });
  assert.deepEqual(await submitCaptainStanding(actor, bound, draft, signal()), { status: "confirmed", standing: receipt });
  assert.deepEqual(await submitCaptainStanding(actor, bound, { ...change, extra: 1 }, signal()), { status: "rejected" });
  assert.deepEqual(await submitCaptainStanding("", bound, change, signal()), { status: "rejected" });
  assert.equal(fetch.mock.callCount(), 1);
});
test("only exact refusal envelopes settle a mutation", async t => {
  const bound = session(operator);
  const cases = [
    [400, { error: "INVALID_REQUEST" }, { status: "rejected" }],
    [401, { error: "UNAUTHORIZED" }, { status: "denied", httpStatus: 401 }],
    [403, { error: "FORBIDDEN" }, { status: "denied", httpStatus: 403 }],
    [409, { error: "CAPTAIN_STANDING_VERSION_CONFLICT" }, { status: "conflict" }],
    [404, { error: "NOT_FOUND" }, { status: "unknown" }],
    [503, { error: "UNAVAILABLE" }, { status: "unknown" }],
    [409, { error: "CAPTAIN_STANDING_VERSION_CONFLICT", extra: 1 }, { status: "unknown" }],
    [409, { error: "INVALID_REQUEST" }, { status: "unknown" }],
    [200, { ...receipt, actorId: "other" }, { status: "unknown" }],
    [200, { ...receipt, version: 3 }, { status: "unknown" }],
    [200, { ...receipt, status: "REVOKED" }, { status: "unknown" }],
    [200, { ...receipt, extra: 1 }, { status: "unknown" }],
    [201, receipt, { status: "unknown" }],
  ];
  let current;
  const fetch = mockDsh(t, bound, async () => reply(current[1], current[0]));
  for (const value of cases) { current = value; assert.deepEqual(await submit(bound), value[2]); }
  assert.equal(fetch.mock.callCount(), cases.length);
});
test("read refusals do not return data", async t => {
  const bound = session(operator);
  let status = 401;
  const codes = { 401: "UNAUTHORIZED", 403: "FORBIDDEN", 404: "NOT_FOUND", 409: "CAPTAIN_STANDING_VERSION_CONFLICT" };
  mockDsh(t, bound, async () => reply({ error: codes[status] }, status));
  for (status of [401, 403, 404, 409]) await assert.rejects(detailFixture(actor, bound, signal()));
});
test("pre-abort prevents dispatch; loss of response remains unknown without retry", async t => {
  const bound = session(operator);
  const fetch = mockDsh(t, bound, async () => { throw new Error("network lost"); });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(detailFixture(actor, bound, controller.signal));
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(await submit(bound), { status: "unknown" });
  assert.equal(fetch.mock.callCount(), 1);
});

test("shared contract independently rejects invalid pagination and command values", async () => {
  const { operatorCaptainStandingPageFrom, isOperatorCaptainCursor, operatorCaptainStandingChangeFrom } = await import("@bthwani/dsh");
  for (const value of [null, [], "page", { items: null }]) assert.equal(operatorCaptainStandingPageFrom(value, "PENDING", 20), undefined);
  for (const limit of [0, 51, 1.5]) assert.equal(operatorCaptainStandingPageFrom(page(), "PENDING", limit), undefined);
  assert.equal(operatorCaptainStandingPageFrom(page(), "UNKNOWN", 20), undefined);
  assert.equal(isOperatorCaptainCursor(123, "PENDING"), false);
  assert.deepEqual(operatorCaptainStandingPageFrom(page(), "PENDING", 20), page());
  for (const value of [null, [], { ...change, expectedVersion: 0 }, { ...change, operationId: 123 }, { ...change, reason: 123 }]) {
    assert.equal(operatorCaptainStandingChangeFrom(value), undefined);
  }
  assert.deepEqual(operatorCaptainStandingChangeFrom(change), change);
});

test("browser rejects a short continuation even with a different cursor", async t => {
  const bound = session(operator);
  mockDsh(t, bound, async () => reply(page([row], "later")));
  await assert.rejects(listFixture("PENDING", cursor, bound, signal()));
});

test("direct profile navigation accepts only the canonical actor route", () => {
  for (const actorId of ["captain-a", "ت".repeat(64), "a?b#c", "%2F", "😀".repeat(32)]) {
    assert.equal(captainProfilePath(actorId), "/captains/" + encodeURIComponent(actorId));
  }
  for (const actorId of ["", ".", "..", "../captains", "a/b", "a\\b", " a", "a\n", "\ud800", "ت".repeat(65), null]) {
    assert.equal(captainProfilePath(actorId), undefined);
  }
});
test("browser refuses invalid or foreign cursor without making a request", async t => {
  const bound = session(operator);
  const fetch = mockDsh(t, bound, async () => reply(page()));
  const foreign = Buffer.from("APPROVED\ncaptain-a").toString("base64url");
  for (const invalid of [foreign, "next", cursor + "="]) {
    await assert.rejects(listFixture("PENDING", invalid, bound, signal()));
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("browser command snapshot rejects accessors before dispatch", async t => {
  const bound = session(operator);
  let reads = 0;
  const fetch = mockDsh(t, bound, async () => reply(receipt));
  const draft = { ...change, get status() { return ++reads === 1 ? "APPROVED" : "REVOKED"; } };
  assert.deepEqual(await submitCaptainStanding(actor, bound, draft, signal()), { status: "rejected" });
  assert.equal(reads, 0);
  assert.equal(fetch.mock.callCount(), 0);
});

test("standing snapshots reject foreign properties and return independent data", async () => {
  const { operatorCaptainStandingPageFrom, operatorCaptainStandingChangeFrom } = await import("@bthwani/dsh");
  let reads = 0;
  const accessor = { ...row, get version() { reads++; return 1; } };
  const foreign = Object.defineProperty({ ...row }, "hidden", { value: true });
  const list = [row];
  list[Symbol.iterator] = () => { reads++; throw Error("iterator invoked"); };
  for (const value of [accessor, foreign, { ...row, [Symbol("extra")]: 1 }]) {
    assert.equal(operatorCaptainStandingFrom(value), undefined);
  }
  assert.equal(operatorCaptainStandingPageFrom({ items: list }, "PENDING", 20), undefined);
  assert.equal(operatorCaptainStandingPageFrom({ items: [row], nextCursor: undefined }, "PENDING", 20), undefined);
  assert.equal(operatorCaptainStandingChangeFrom(Object.defineProperty({ ...change }, "hidden", { value: 1 })), undefined);
  assert.equal(reads, 0);
  const original = { ...row };
  const result = operatorCaptainStandingPageFrom({ items: [original] }, "PENDING", 20);
  original.version = 9;
  assert.deepEqual(result, { items: [row] });
});

test("operator binding uses canonical Identity actor IDs before dispatch", async t => {
  const bound = session(operator);
  const invalid = ["", " a", "a ", "a\n", "a\u0000", "a\u0085b", "\ud800", "ت".repeat(65), "x".repeat(129)];
  const fetch = mockDsh(t, bound, async () =>
    reply(page()));
  for (const id of invalid) await assert.rejects(listFixture("PENDING", undefined, session(id), signal()), undefined, JSON.stringify(id));
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(await listFixture("PENDING", undefined, bound, signal()), page());
  assert.equal(fetch.mock.callCount(),1);
});
test("the total receipt budget rejects late bodies even before its timer fires", async t => {
  for (const scenario of ["page", "detail", "confirmed", "denial"]) {
    await t.test(scenario, async st => {
      const bound = session(operator);
      let now = performance.now();
      const start = now;
      st.mock.method(performance, "now", () => now);
      const value = scenario === "page" ? page() : scenario === "detail" ? row :
        scenario === "confirmed" ? receipt : { error: "FORBIDDEN" };
      const bytes = new TextEncoder().encode(JSON.stringify(value));
      const fetch = mockDsh(st, bound, async () => {
        now = start + 14000;
        return new Response(new ReadableStream({
          pull(controller) {
            now = start + 15000;
            controller.enqueue(bytes);
            controller.close();
          },
        }, { highWaterMark: 0 }), {
          status: scenario === "denial" ? 403 : 200,
          headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
        });
      });
      if (scenario === "page") await assert.rejects(read(bound));
      else if (scenario === "detail") await assert.rejects(detailFixture(actor, bound, signal()));
      else assert.deepEqual(await submit(bound), { status: "unknown" });
      assert.equal(fetch.mock.callCount(), 1);
    });
  }
});
