import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { dshDevelopmentBrowserOrigin } from "@bthwani/dsh";
import { loadPolicyCities } from "./policy-city-directory.ts";

const unavailable = { cities: [], status: "unavailable" };
const ids = (start, count) =>
  Array.from({ length: count }, (_, i) => `city-${String(start + i).padStart(3, "0")}`);

test("policy city directory admits only complete, bounded, single-revision owner reads", async (t) => {
  const original = process.env.OPERATOR_POLICY_DSH_ORIGIN;
  const calls = [];
  let replies = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://localhost");
    calls.push({
      method: request.method,
      path: url.pathname,
      query: [...url.searchParams].sort(([a], [b]) => a.localeCompare(b)),
      authorization: request.headers.authorization,
      cookie: request.headers.cookie,
    });
    const reply = replies.shift();
    if (reply === undefined) {
      response.writeHead(503).end();
      return;
    }
    response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    response.end(JSON.stringify(reply));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    if (original === undefined) delete process.env.OPERATOR_POLICY_DSH_ORIGIN;
    else process.env.OPERATOR_POLICY_DSH_ORIGIN = original;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const nativeFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, dshDevelopmentBrowserOrigin);
    assert.equal(init.credentials, "omit");
    return nativeFetch("http://127.0.0.1:" + server.address().port + url.pathname + url.search, init);
  });

  const run = async (pages, expectedCursors) => {
    replies = [...pages];
    calls.length = 0;
    const result = await loadPolicyCities();
    assert.deepEqual(calls, expectedCursors.map((cursor) => ({
      method: "GET",
      path: "/v1/public/cities",
      query: cursor === undefined ? [["limit", "50"]] : [["cursor", cursor], ["limit", "50"]],
      authorization: undefined,
      cookie: undefined,
    })));
    assert.equal(replies.length, 0, "fixture pages must all be consumed");
    return result;
  };

  await t.test("empty current result and complete pagination retain owner order and labels", async () => {
    assert.deepEqual(await run([{ items: [], revision: 0 }], [undefined]), {
      cities: [], status: "current",
    });
    const first = ids(0, 50);
    assert.deepEqual(await run([
      { items: first, revision: 17, nextCursor: "page2" },
      { items: ["sanaa", "aden"], revision: 17 },
    ], [undefined, "page2"]), {
      cities: [...first.map((value) => ({ value, label: value })),
        { value: "sanaa", label: "صنعاء" }, { value: "aden", label: "عدن" }],
      status: "current",
    });
  });

  await t.test("revision changes, overlap and incomplete continuation fail closed", async () => {
    const first = { items: ids(0, 50), revision: 17, nextCursor: "page2" };
    for (const next of [
      { items: ["sanaa"], revision: 18 },
      { items: ["city-000"], revision: 17 },
      { items: [], revision: 17 },
    ]) {
      assert.deepEqual(await run([first, next], [undefined, "page2"]), unavailable);
    }
    assert.deepEqual(await run([
      { items: ["sanaa"], revision: 17, nextCursor: "page2" },
    ], [undefined]), unavailable);
    assert.deepEqual(await run([
      first,
      { items: ids(50, 50), revision: 17, nextCursor: "page3" },
      { items: ids(100, 50), revision: 17, nextCursor: "page2" },
    ], [undefined, "page2", "page3"]), unavailable);
  });

  await t.test("page budget distinguishes a complete tenth page from truncation", async () => {
    const pages = Array.from({ length: 10 }, (_, i) => ({
      items: ids(i * 50, 50), revision: 17, nextCursor: `page${i + 2}`,
    }));
    const cursors = [undefined, ...Array.from({ length: 9 }, (_, i) => `page${i + 2}`)];
    assert.deepEqual(await run(pages, cursors), unavailable);
    const { nextCursor: _next, ...last } = pages[9];
    const complete = await run([...pages.slice(0, 9), last], cursors);
    assert.equal(complete.status, "current");
    assert.deepEqual(complete.cities.map(({ value }) => value), ids(0, 500));
  });

  await t.test("unavailable owner and missing or foreign origin never become current", async () => {
    assert.deepEqual(await run([], [undefined]), unavailable);
    assert.deepEqual(await run([
      { items: ids(0, 50), revision: 17, nextCursor: "page2" },
    ], [undefined, "page2"]), unavailable);
    for (const origin of [undefined, "https://example.invalid"]) {
      if (origin === undefined) delete process.env.OPERATOR_POLICY_DSH_ORIGIN;
      else process.env.OPERATOR_POLICY_DSH_ORIGIN = origin;
      assert.equal((await run([{ items: ["sanaa"], revision: 18 }], [undefined])).status, "current");
    }
    assert.deepEqual(await run([{ items: ["sanaa"], revision: 18 }], [undefined]), {
      cities: [{ value: "sanaa", label: "صنعاء" }], status: "current",
    });
  });

  await t.test("complete directory cannot outlive the original monotonic traversal budget", async child => {
    let clock = performance.now();
    child.mock.method(performance,"now",()=>clock);
    const observedFetch = globalThis.fetch;
    child.mock.method(globalThis,"fetch",async(...args)=>{
      const response = await observedFetch(...args);
      clock += 3000;
      return response;
    });
    assert.deepEqual(await run([
      {items:ids(0,50),revision:19,nextCursor:"page2"},
      {items:["sanaa"],revision:19},
    ],[undefined,"page2"]),unavailable);
  });
});
