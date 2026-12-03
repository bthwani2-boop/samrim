import assert from "node:assert/strict";
import { test } from "node:test";
import { operatorCaptainStandingFrom } from "@bthwani/dsh";
import { captainProfilePath, readCaptainPage, readCaptainStanding, submitCaptainStanding } from "./captain-standing-browser.ts";

const actor = "captain-1";
const operator = "operator-1";
const cursor = Buffer.from("PENDING\ncaptain-0").toString("base64url");
const row = { actorId: actor, status: "PENDING", version: 1 };
const change = { status: "APPROVED", expectedVersion: 1, operationId: "operation-1234", reason: "Review verified" };
const signal = () => new AbortController().signal;
const reply = (value, status = 200, headers = {}) => new Response(JSON.stringify(value), {
  status, headers: { "Content-Type": "application/json", "Cache-Control": "private, no-store, max-age=0", "X-BThwani-Operator": operator, ...headers },
});
const page = (items = [row], nextCursor) => ({ items, ...(nextCursor === undefined ? {} : { nextCursor }) });
const receipt = { ...row, status: "APPROVED", version: 2 };
const read = () => readCaptainPage("PENDING", undefined, operator, signal());
const submit = () => submitCaptainStanding(actor, operator, change, signal());

test("canonical list and detail are bound to the server actor", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async (path, init) => {
    assert.equal(init.method, "GET");
    assert.equal(init.credentials, "same-origin");
    assert.equal(init.redirect, "error");
    assert.equal(init.cache, "no-store");
    assert.equal(init.headers["X-BThwani-Operator"], operator);
    if (path === "/api/captains/captain-1/standing") return reply(row);
    assert.equal(path, `/api/captains?status=PENDING&limit=20&cursor=${cursor}`);
    return reply(page([]));
  });
  assert.deepEqual(await readCaptainPage("PENDING", cursor, operator, signal()), page([]));
  assert.deepEqual(await readCaptainStanding(actor, operator, signal()), row);
  assert.equal(fetch.mock.callCount(), 2);
});
test("rejects private representation and projection violations", async t => {
  const responses = [
    () => reply(page(), 200, { "Cache-Control": "private, max-age=60" }),
    () => reply(page(), 201),
    () => reply(page(), 200, { "X-BThwani-Operator": "other" }),
    () => reply(page(), 200, { "Content-Type": "text/plain" }),
    () => new Response(Uint8Array.of(255), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "X-BThwani-Operator": operator } }),
    () => reply("x".repeat(40000)),
    () => reply(page([{ ...row, status: "APPROVED" }])),
    () => reply(page([row, row])),
    () => reply({ ...page(), extra: 1 }),
    () => reply(page([], "!")),
    () => reply(page(Array.from({ length: 21 }, (_, n) => ({ ...row, actorId: "captain-" + n })))),
  ];
  const fetch = t.mock.method(globalThis, "fetch", async () => responses.shift()());
  for (let n = responses.length; n > 0; n--) await assert.rejects(read());
  assert.equal(fetch.mock.callCount(), 11);
});
test("rejects wrong detail, repeated cursor and invalid request selectors", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async path =>
    path.includes("standing") ? reply({ ...row, actorId: "other" }) : reply(page(Array.from({ length: 20 }, (_, n) => ({ ...row, actorId: "captain-" + String(n).padStart(2, "0") })), cursor)));
  await assert.rejects(readCaptainStanding(actor, operator, signal()));
  await assert.rejects(readCaptainPage("PENDING", cursor, operator, signal()));
  await assert.rejects(readCaptainStanding("", operator, signal()));
  await assert.rejects(readCaptainPage("UNKNOWN", undefined, operator, signal()));
  await assert.rejects(readCaptainPage("PENDING", "!", operator, signal()));
  await assert.rejects(readCaptainPage("PENDING", undefined, "", signal()));
  await assert.rejects(readCaptainPage("PENDING", undefined, "\ud800", signal()));
  assert.equal(fetch.mock.callCount(), 2);
});
test("canonical projection rejects malformed and foreign fields", () => {
  assert.deepEqual(operatorCaptainStandingFrom(row), row);
  for (const value of [null, [], { ...row, actorId: "" }, { ...row, extra: 1 }, { ...row, version: -1 }]) {
    assert.equal(operatorCaptainStandingFrom(value), undefined);
  }
});
test("mutation dispatches the exact immutable command and confirms its receipt", async t => {
  const draft = { ...change };
  const fetch = t.mock.method(globalThis, "fetch", async (path, init) => {
    assert.equal(path, "/api/captains/captain-1/standing");
    assert.equal(init.method, "PATCH");
    assert.equal(init.headers["X-BThwani-Operator"], operator);
    assert.equal(init.headers["Content-Type"], "application/json");
    assert.deepEqual(JSON.parse(init.body), change);
    draft.status = "REVOKED";
    return reply(receipt);
  });
  assert.deepEqual(await submitCaptainStanding(actor, operator, draft, signal()), { status: "confirmed", standing: receipt });
  assert.deepEqual(await submitCaptainStanding(actor, operator, { ...change, extra: 1 }, signal()), { status: "rejected" });
  assert.deepEqual(await submitCaptainStanding("", operator, change, signal()), { status: "rejected" });
  assert.equal(fetch.mock.callCount(), 1);
});
test("only exact refusal envelopes settle a mutation", async t => {
  const cases = [
    [400, { code: "INVALID_REQUEST" }, { status: "rejected" }],
    [401, { code: "UNAUTHORIZED" }, { status: "denied", httpStatus: 401 }],
    [403, { code: "FORBIDDEN" }, { status: "denied", httpStatus: 403 }],
    [409, { code: "CONFLICT" }, { status: "conflict" }],
    [404, { code: "NOT_FOUND" }, { status: "unknown" }],
    [503, { code: "UNAVAILABLE" }, { status: "unknown" }],
    [409, { code: "CONFLICT", extra: 1 }, { status: "unknown" }],
    [409, { code: "INVALID_REQUEST" }, { status: "unknown" }],
    [200, { ...receipt, actorId: "other" }, { status: "unknown" }],
    [200, { ...receipt, version: 3 }, { status: "unknown" }],
    [200, { ...receipt, status: "REVOKED" }, { status: "unknown" }],
    [200, { ...receipt, extra: 1 }, { status: "unknown" }],
    [201, receipt, { status: "unknown" }],
  ];
  let current;
  const fetch = t.mock.method(globalThis, "fetch", async () => reply(current[1], current[0]));
  for (const value of cases) { current = value; assert.deepEqual(await submit(), value[2]); }
  assert.equal(fetch.mock.callCount(), cases.length);
});
test("read refusals do not return data", async t => {
  let status = 401;
  const codes = { 401: "UNAUTHORIZED", 403: "FORBIDDEN", 404: "NOT_FOUND", 409: "CONFLICT" };
  t.mock.method(globalThis, "fetch", async () => reply({ code: codes[status] }, status));
  for (status of [401, 403, 404, 409]) await assert.rejects(readCaptainStanding(actor, operator, signal()));
});
test("pre-abort prevents dispatch; loss of response remains unknown without retry", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("network lost"); });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(readCaptainStanding(actor, operator, controller.signal));
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(await submit(), { status: "unknown" });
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
  t.mock.method(globalThis, "fetch", async () => reply(page([row], "later")));
  await assert.rejects(readCaptainPage("PENDING", cursor, operator, signal()));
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
  const fetch = t.mock.method(globalThis, "fetch", async () => reply(page()));
  const foreign = Buffer.from("APPROVED\ncaptain-a").toString("base64url");
  for (const invalid of [foreign, "next", cursor + "="]) {
    await assert.rejects(readCaptainPage("PENDING", invalid, operator, signal()));
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("browser command snapshot rejects accessors before dispatch", async t => {
  let reads = 0;
  const fetch = t.mock.method(globalThis, "fetch", async () => reply(receipt));
  const draft = { ...change, get status() { return ++reads === 1 ? "APPROVED" : "REVOKED"; } };
  assert.deepEqual(await submitCaptainStanding(actor, operator, draft, signal()), { status: "rejected" });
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
  const invalid = ["", " a", "a ", "a\n", "a\u0000", "a\u0085b", "\ud800", "ت".repeat(65), "x".repeat(129)];
  const fetch = t.mock.method(globalThis, "fetch", async (_path, init) =>
    reply(page(), 200, { "X-BThwani-Operator": init.headers["X-BThwani-Operator"] }));
  for (const id of invalid) await assert.rejects(readCaptainPage("PENDING", undefined, id, signal()), undefined, JSON.stringify(id));
  assert.equal(fetch.mock.callCount(), 0);
  for (const id of ["operator", "a b", "\ufeffa", "ت".repeat(64), "😀".repeat(32), "a/b"]) {
    assert.deepEqual(await readCaptainPage("PENDING", undefined, id, signal()), page());
    assert.equal(fetch.mock.calls.at(-1).arguments[1].headers["X-BThwani-Operator"], encodeURIComponent(id));
  }
});
test("the total receipt budget rejects late bodies even before its timer fires", async t => {
  for (const scenario of ["page", "detail", "confirmed", "denial"]) {
    await t.test(scenario, async st => {
      let now = 0;
      st.mock.method(performance, "now", () => now);
      const value = scenario === "page" ? page() : scenario === "detail" ? row :
        scenario === "confirmed" ? receipt : { code: "FORBIDDEN" };
      const bytes = new TextEncoder().encode(JSON.stringify(value));
      const fetch = st.mock.method(globalThis, "fetch", async () => {
        now = 9000;
        return new Response(new ReadableStream({
          pull(controller) {
            now = 10000;
            controller.enqueue(bytes);
            controller.close();
          },
        }, { highWaterMark: 0 }), {
          status: scenario === "denial" ? 403 : 200,
          headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "X-BThwani-Operator": operator },
        });
      });
      if (scenario === "page") await assert.rejects(read());
      else if (scenario === "detail") await assert.rejects(readCaptainStanding(actor, operator, signal()));
      else assert.deepEqual(await submit(), { status: "unknown" });
      assert.equal(fetch.mock.callCount(), 1);
    });
  }
});
