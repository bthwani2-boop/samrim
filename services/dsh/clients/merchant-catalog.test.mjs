import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { createMerchantCatalogDraft, listMerchantCatalog, parseMerchantCatalogDraftHistory, parseMerchantCatalogPage, parseMerchantInventorySummary, readMerchantCatalogDraftHistory, readMerchantInventorySummary, updateMerchantCatalogDraft, validMerchantCatalogDraft, validMerchantCatalogDraftEdit } from "./merchant-catalog.ts";

const fixtureBearer = Buffer.alloc(32, 7).toString("base64url");
const offer = {
  id: "of-a", storeId: "store-a", productId: "p-a", name: "مادة تجريبية",
  variantId: "v-a", priceYer: "1200", stockUnits: 0, draftVersion: 1, draftEditable: true, productActive: false,
  variantSellable: false, requiredAttributesValid: false, published: false, available: false,
};
const page = { actorId: "merchant-a", storeId: "store-a", items: [offer] };
const clone = value => structuredClone(value);

test("private draft is visible only in its exact owner actor and Store scope", () => {
  assert.deepEqual(parseMerchantCatalogPage(clone(page), "merchant-a", "store-a"), page);
  assert.throws(() => parseMerchantCatalogPage(clone(page), "merchant-b", "store-a"), { message: "OWNER_RESPONSE_INVALID" });
  assert.throws(() => parseMerchantCatalogPage(clone(page), "merchant-a", "store-b"), { message: "OWNER_RESPONSE_INVALID" });
  assert.throws(() => parseMerchantCatalogPage({ ...page, items: [{ ...offer, storeId: "store-b" }] }, "merchant-a", "store-a"));
});
test("private catalog distinguishes shared identity without admitting a foreign Store offer", () => {
  const shared = { ...offer, productScope: "SHARED", draftEditable: false };
  assert.deepEqual(parseMerchantCatalogPage({ ...page, items: [shared] }, "merchant-a", "store-a").items, [shared]);
  for (const item of [{ ...shared, productScope: "GLOBAL" }, { ...shared, storeId: "store-b" }]) {
    assert.throws(() => parseMerchantCatalogPage({ ...page, items: [item] }, "merchant-a", "store-a"), { code: "OWNER_RESPONSE_INVALID" });
  }
});
test("private catalog rejects invalid amounts, duplicate ids, broken cursor and unknown fields", () => {
  assert.throws(() => parseMerchantCatalogPage({ ...page, items: [{ ...offer, priceYer: "9223372036854775808" }] }, "merchant-a", "store-a"));
  assert.throws(() => parseMerchantCatalogPage({ ...page, items: [{ ...offer, priceYer: "001" }] }, "merchant-a", "store-a"));
  assert.throws(() => parseMerchantCatalogPage({ ...page, items: [offer, offer] }, "merchant-a", "store-a"));
  assert.throws(() => parseMerchantCatalogPage({ ...page, nextCursor: "different" }, "merchant-a", "store-a"));
  assert.throws(() => parseMerchantCatalogPage({ ...page, extraActor: "merchant-b" }, "merchant-a", "store-a"));
});
test("owner GET carries bearer and keyset only to local DSH without browser cookies", async t => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls++;
    assert.equal(url, "http://127.0.0.1:3202/v1/stores/store-a/catalog?limit=20");
    assert.equal(init.method, "GET");
    assert.equal(init.credentials, "omit");
    assert.equal(init.headers.Authorization, "Bearer " + fixtureBearer);
    return new Response(JSON.stringify(page), {
      status: 200,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  });
  assert.deepEqual(await listMerchantCatalog("http://127.0.0.1:3202",
    "store-a", "merchant-a", fixtureBearer, { limit: 20 }), page);
  assert.equal(calls, 1);
});
test("private catalog forwards literal search with keyset and rejects unsafe terms", async t => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    calls++;
    const params = new URL(url).searchParams;
    assert.equal(params.get("q"), "مادة%_");
    assert.equal(params.get("cursor"), "of-0");
    return Response.json(page, { headers: { "Cache-Control": "no-store" } });
  });
  await listMerchantCatalog("http://127.0.0.1:3202", "store-a", "merchant-a", fixtureBearer,
    { query: "مادة%_", cursor: "of-0" });
  for (const query of ["a".repeat(81), "\u0000", "\uD800"]) {
    await assert.rejects(() => listMerchantCatalog("http://127.0.0.1:3202",
      "store-a", "merchant-a", fixtureBearer, { query }), { message: "INVALID_REQUEST" });
  }
  assert.equal(calls, 1);
});
test("owner status filter is forwarded and incompatible owner rows fail closed", async t => {
  let calls = 0;
  const fetch = t.mock.method(globalThis, "fetch", async url => {
    calls++;
    assert.equal(new URL(url).searchParams.get("status"), "unpublished");
    return Response.json(page, { headers: { "Cache-Control": "no-store" } });
  });
  const read = status => listMerchantCatalog("http://127.0.0.1:3202", "store-a", "merchant-a", fixtureBearer, { status });
  assert.deepEqual(await read("unpublished"), page);
  await assert.rejects(() => read("invalid"), { message: "INVALID_REQUEST" });
  assert.equal(calls, 1);
  fetch.mock.mockImplementation(async () => Response.json(page, { headers: { "Cache-Control": "no-store" } }));
  await assert.rejects(() => read("published"), { message: "OWNER_RESPONSE_INVALID" });
});
test("owner failure, cacheable response and account switches fail closed", async t => {
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify(page), {
    headers: { "Content-Type": "application/json" },
  }));
  await assert.rejects(() => listMerchantCatalog("http://127.0.0.1:3202",
    "store-a", "merchant-a", fixtureBearer));
  await assert.rejects(() => listMerchantCatalog("http://evil.invalid",
    "store-a", "merchant-a", fixtureBearer));
  await assert.rejects(() => listMerchantCatalog("http://127.0.0.1:3202",
    "store-a", "merchant-b", fixtureBearer));
});

const draftCommand = { operationId: "create-draft-0001", name: "مسودة", priceYer: "2400", stockUnits: 3 };
const draftOffer = {
  ...offer, id: "of-new", name: "مسودة", priceYer: "2400", stockUnits: 3,
};
test("creating a Store draft sends an idempotent POST with bearer and no cookies", async t => {
  let seen = 0;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    seen++;
    assert.equal(url, "http://127.0.0.1:3202/v1/stores/store-a/catalog");
    assert.equal(init.method, "POST");
    assert.equal(init.credentials, "omit");
    assert.equal(init.headers.Authorization, "Bearer " + fixtureBearer);
    assert.deepEqual(JSON.parse(init.body), draftCommand);
    return Response.json({ offer: draftOffer, replay: false }, {
      status: 201, headers: { "Cache-Control": "no-store" },
    });
  });
  const result = await createMerchantCatalogDraft(
    "http://127.0.0.1:3202", "store-a", fixtureBearer, draftCommand);
  assert.equal(result.offer.id, "of-new");
  assert.equal(result.replay, false);
  assert.equal(seen, 1);
});
test("idempotent replay returns the same owner Offer and no duplicate", async t => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ offer: draftOffer, replay: true }, {
    status: 200, headers: { "Cache-Control": "no-store" },
  }));
  assert.deepEqual(await createMerchantCatalogDraft(
    "http://127.0.0.1:3202", "store-a", fixtureBearer, draftCommand), {
    offer: draftOffer, replay: true,
  });
});
test("invalid or unsafe Merchant draft is denied before dispatch", async t => {
  let called = 0;
  t.mock.method(globalThis, "fetch", async () => { called++; throw Error("should never dispatch"); });
  for (const change of [
    { ...draftCommand, operationId: "short" },
    { ...draftCommand, name: "" },
    { ...draftCommand, priceYer: "0" },
    { ...draftCommand, priceYer: "9223372036854775808" },
    { ...draftCommand, stockUnits: -1 },
    { ...draftCommand, stockUnits: 2147483648 },
  ]) {
    assert.equal(validMerchantCatalogDraft(change), false);
    await assert.rejects(() => createMerchantCatalogDraft(
      "http://127.0.0.1:3202", "store-a", fixtureBearer, change));
  }
  assert.equal(called, 0);
});
test("owner cannot claim a draft was published or for another Store", async t => {
  t.mock.method(globalThis, "fetch", async () => Response.json({
    offer: { ...draftOffer, published: true }, replay: false,
  }, { status: 201, headers: { "Cache-Control": "no-store" } }));
  await assert.rejects(() => createMerchantCatalogDraft(
    "http://127.0.0.1:3202", "store-a", fixtureBearer, draftCommand), {
    message: "OPERATION_RESULT_UNKNOWN",
  });
});
test("lost draft write acknowledgment stays unknown and must reuse the operation ID", async t => {
  t.mock.method(globalThis, "fetch", async () => { throw Error("connection closed after commit"); });
  await assert.rejects(() => createMerchantCatalogDraft(
    "http://127.0.0.1:3202", "store-a", fixtureBearer, draftCommand), {
    message: "OPERATION_RESULT_UNKNOWN",
  });
});

const edited = {
  operationId: "edit-draft-0001", expectedVersion: 1,
  name: "مسودة معدلة", priceYer: "3500", stockUnits: 5,
};
const editedOffer = { ...draftOffer, name: edited.name, priceYer: edited.priceYer,
  stockUnits: edited.stockUnits, draftVersion: 2 };

test("draft create and edit bind receipts to the owner's Unicode whitespace rules", async t => {
  const name = "قهوة\uFEFF";
  const inputName = `\u0085${name}\u2003`;
  const endpoint = "http://127.0.0.1:3202";
  const request = t.mock.method(globalThis, "fetch", async (_url, init) => {
    assert.equal(JSON.parse(init.body).name, inputName);
    const create = init.method === "POST";
    return Response.json({ offer: { ...(create ? draftOffer : editedOffer), name }, replay: false }, {
      status: create ? 201 : 200, headers: { "Cache-Control": "no-store" },
    });
  });
  assert.equal((await createMerchantCatalogDraft(endpoint, "store-a", fixtureBearer, { ...draftCommand, name: inputName })).offer.name, name);
  assert.equal((await updateMerchantCatalogDraft(endpoint, "store-a", "of-new", fixtureBearer, { ...edited, name: inputName })).offer.name, name);
  for (const invalid of ["\u0085", "ق\u0081هوة", "قهوة\uD800"]) {
    const create = { ...draftCommand, name: invalid };
    const edit = { ...edited, name: invalid };
    assert.equal(validMerchantCatalogDraft(create), false);
    assert.equal(validMerchantCatalogDraftEdit(edit), false);
    await assert.rejects(createMerchantCatalogDraft(endpoint, "store-a", fixtureBearer, create), { code: "INVALID_STORE_DRAFT" });
    await assert.rejects(updateMerchantCatalogDraft(endpoint, "store-a", "of-new", fixtureBearer, edit), { code: "INVALID_STORE_DRAFT" });
  }
  assert.equal(request.mock.callCount(), 2);
});
test("private merchant draft edit targets exact Store/Offer with CAS and authenticated bearer", async t => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls++;
    assert.equal(url, "http://127.0.0.1:3202/v1/stores/store-a/catalog/of-new");
    assert.equal(init.method, "PATCH");
    assert.equal(init.credentials, "omit");
    assert.equal(init.headers.Authorization, "Bearer " + fixtureBearer);
    assert.deepEqual(JSON.parse(init.body), edited);
    return Response.json({ offer: editedOffer, replay: false }, {
      headers: { "Cache-Control": "no-store" },
    });
  });
  const result = await updateMerchantCatalogDraft(
    "http://127.0.0.1:3202", "store-a", "of-new", fixtureBearer, edited);
  assert.equal(result.offer.draftVersion, 2);
  assert.equal(calls, 1);
});
test("same draft edit key replays immutable historical version", async t => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ offer: editedOffer, replay: true }, {
    headers: { "Cache-Control": "no-store" },
  }));
  const result = await updateMerchantCatalogDraft(
    "http://127.0.0.1:3202", "store-a", "of-new", fixtureBearer, edited);
  assert.equal(result.replay, true);
  assert.equal(result.offer.draftVersion, 2);
});
test("edit rejects unapproved or malformed version and cross-Store response before displaying", async t => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    return Response.json({ offer: { ...editedOffer, storeId: "store-b" }, replay: false }, {
      headers: { "Cache-Control": "no-store" },
    });
  });
  for (const change of [
    { ...edited, expectedVersion: 0 }, { ...edited, expectedVersion: 1.5 },
    { ...edited, expectedVersion: Number.MAX_SAFE_INTEGER + 2 },
    { ...edited, priceYer: "0" }, { ...edited, stockUnits: -1 },
  ]) {
    assert.equal(validMerchantCatalogDraftEdit(change), false);
    await assert.rejects(() => updateMerchantCatalogDraft(
      "http://127.0.0.1:3202", "store-a", "of-new", fixtureBearer, change));
  }
  assert.equal(calls, 0);
  await assert.rejects(() => updateMerchantCatalogDraft(
    "http://127.0.0.1:3202", "store-a", "of-new", fixtureBearer, edited), {
    message: "OPERATION_RESULT_UNKNOWN",
  });
  assert.equal(calls, 1);
});
test("owner version conflict is explicit and a lost edit acknowledgement remains unknown", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ code: "CATALOG_DRAFT_VERSION_CONFLICT" }, {
    status: 409, headers: { "Cache-Control": "no-store" },
  }));
  await assert.rejects(() => updateMerchantCatalogDraft(
    "http://127.0.0.1:3202", "store-a", "of-new", fixtureBearer, edited),
    { message: "CATALOG_DRAFT_VERSION_CONFLICT" });
  fetch.mock.mockImplementation(async () => { throw Error("connection closed after PostgreSQL COMMIT"); });
  await assert.rejects(() => updateMerchantCatalogDraft(
    "http://127.0.0.1:3202", "store-a", "of-new", fixtureBearer, edited),
    { message: "OPERATION_RESULT_UNKNOWN" });
});

test("complete inventory summary verifies owner scope and counter invariants", async t => {
  const summary = { actorId: "merchant-a", storeId: "store-a", totalOffers: 132,
    publishedOffers: 120, availableOffers: 115, unavailableOffers: 5, stockoutOffers: 2 };
  assert.deepEqual(parseMerchantInventorySummary(summary, "merchant-a", "store-a"), summary);
  for (const bad of [{...summary, actorId:"merchant-b"}, {...summary, storeId:"store-b"},
    {...summary, stockoutOffers:6}, {...summary, unavailableOffers:4},
    {...summary, publishedOffers:133}, {...summary, totalOffers:-1},
    {...summary, totalOffers:Number.MAX_SAFE_INTEGER+1}, {...summary, extra:0}]) {
    assert.throws(() => parseMerchantInventorySummary(bad,"merchant-a","store-a"), {code:"OWNER_RESPONSE_INVALID"});
  }
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url,"http://127.0.0.1:3202/v1/stores/store-a/inventory-summary");
    assert.equal(init.method,"GET");
    assert.equal(init.headers.Authorization,"Bearer " + fixtureBearer);
    return Response.json(summary,{headers:{"Cache-Control":"no-store"}});
  });
  assert.deepEqual(await readMerchantInventorySummary("http://127.0.0.1:3202","store-a","merchant-a",fixtureBearer),summary);
});

test("draft history is scoped, paginated, exact and bound to the original owner request", async t => {
  assert.equal(typeof readMerchantCatalogDraftHistory, "function");
  const entry = { version:3, previousPriceYer:"9223372036854775807", priceYer:"3000",
    previousStockUnits:7, stockUnits:2, committedAt:"2026-11-27T09:00:00.123456Z" };
  const history = { actorId:"merchant-a", storeId:"store-a", offerId:"of-a", entries:[entry], nextBeforeVersion:"3" };
  assert.deepEqual(parseMerchantCatalogDraftHistory(history,"merchant-a","store-a","of-a",1),history);
  for (const bad of [{...history, actorId:"merchant-b"}, {...history, storeId:"store-b"},
    {...history, offerId:"of-b"}, {...history, nextBeforeVersion:"2"},
    {...history, entries:[{...entry, priceYer:"9223372036854775808"}]},
    {...history, entries:[{...entry, committedAt:"2026-02-30T09:00:00Z"}]},
    {...history, entries:[{...entry, previousStockUnits:-1}]},
    {...history, entries:[entry,entry]}, {...history, extra:true}]) {
    assert.throws(()=>parseMerchantCatalogDraftHistory(bad,"merchant-a","store-a","of-a",1),{code:"OWNER_RESPONSE_INVALID"});
  }
  let calls=0;
  t.mock.method(globalThis, "fetch", async(url,init)=>{
    calls++;
    assert.equal(url,"http://127.0.0.1:3202/v1/stores/store-a/catalog/of-a/draft-history?limit=1&beforeVersion=4");
    assert.equal(init.method,"GET");
    assert.equal(init.headers.Authorization,"Bearer " + fixtureBearer);
    return Response.json(history,{headers:{"Cache-Control":"no-store"}});
  });
  assert.deepEqual(await readMerchantCatalogDraftHistory("http://127.0.0.1:3202","store-a","of-a","merchant-a",fixtureBearer,{limit:1,beforeVersion:"4"}),history);
  await assert.rejects(()=>readMerchantCatalogDraftHistory("http://127.0.0.1:3202","store-a","../bad","merchant-a",fixtureBearer),{code:"INVALID_REQUEST"});
  assert.equal(calls,1);
  assert.throws(()=>parseMerchantCatalogDraftHistory(history,"merchant-a","store-a","of-a",1,"3"),{code:"OWNER_RESPONSE_INVALID"});
});

test("draft history reads one scoped loopback owner and rejects foreign or non-descending pages", async () => {
  const bearer = Buffer.alloc(32, 17).toString("base64url");
  const entry = { version: 3, previousPriceYer: "9223372036854775807", priceYer: "9007199254740993",
    previousStockUnits: 2147483647, stockUnits: 0, committedAt: "2026-11-27T09:00:00.123456Z" };
  const history = { actorId: "merchant-a", storeId: "store-a", offerId: "of-a", entries: [entry], nextBeforeVersion: "3" };
  const calls = [];
  let body = history;
  const server = createServer((req, res) => {
    calls.push([req.method, req.url, req.headers.authorization, req.headers.cookie]);
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const read = beforeVersion => readMerchantCatalogDraftHistory(origin, "store-a", "of-a", "merchant-a", bearer,
    { limit: 1, beforeVersion, signal: AbortSignal.timeout(2000) });
  try {
    for (const before of ["0", "01", "9007199254740992", "-1", "1.5"]) {
      await assert.rejects(read(before), { status: 400, code: "INVALID_REQUEST" });
    }
    assert.equal(calls.length, 0);
    assert.deepEqual(await read("4"), history);
    body = { ...history, offerId: "foreign" };
    await assert.rejects(read("4"), { status: 502, code: "OWNER_RESPONSE_INVALID" });
    body = history;
    await assert.rejects(read("3"), { status: 502, code: "OWNER_RESPONSE_INVALID" });
    body = { actorId: "merchant-a", storeId: "store-a", offerId: "of-a", entries: [] };
    assert.deepEqual(await read("3"), body);
    assert.deepEqual(calls, ["4", "4", "3", "3"].map(before =>
      ["GET", `/v1/stores/store-a/catalog/of-a/draft-history?limit=1&beforeVersion=${before}`,
        `Bearer ${bearer}`, undefined]));
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test("catalog status projection distinguishes eligible, unpublished, unavailable and stockout rows", () => {
  const available = { ...offer, published: true, available: true, productActive: true, draftEditable: false,
    variantSellable: true, requiredAttributesValid: true, stockUnits: 1 };
  for (const [row, status] of [[available, "available"], [available, "published"], [offer, "unpublished"],
    [{ ...available, available: false }, "unavailable"], [{ ...available, stockUnits: 0 }, "stockout"]]) {
    const value = { ...page, items: [row] };
    assert.deepEqual(parseMerchantCatalogPage(value, "merchant-a", "store-a", { status }), value);
  }
  for (const change of [{ available: false }, { productActive: false }, { variantSellable: false },
    { requiredAttributesValid: false }, { priceYer: "0" }, { stockUnits: 0 }]) {
    assert.throws(() => parseMerchantCatalogPage({ ...page, items: [{ ...available, ...change }] },
      "merchant-a", "store-a", { status: "available" }), { code: "OWNER_RESPONSE_INVALID" });
  }
});

test("invalid catalog selectors and commands never dispatch to the owner", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw Error("unexpected dispatch"); });
  const origin = "http://127.0.0.1:3202";
  const bearer = Buffer.alloc(32, 17).toString("base64url");
  for (const options of [{ limit: 0 }, { limit: 51 }, { limit: 1.5 }, { cursor: "../foreign" }]) {
    await assert.rejects(listMerchantCatalog(origin, "store-a", "merchant-a", bearer, options),
      { status: 400, code: "INVALID_REQUEST" });
  }
  await assert.rejects(createMerchantCatalogDraft(origin, "../foreign", bearer, draftCommand),
    { status: 400, code: "INVALID_STORE_DRAFT" });
  await assert.rejects(updateMerchantCatalogDraft(origin, "store-a", "../foreign", bearer, edited),
    { status: 400, code: "INVALID_STORE_DRAFT" });
  await assert.rejects(readMerchantInventorySummary(origin, "../foreign", "merchant-a", bearer),
    { status: 400, code: "INVALID_REQUEST" });
  await assert.rejects(readMerchantInventorySummary(origin, "store-a", "", bearer),
    { status: 400, code: "INVALID_REQUEST" });
  assert.equal(fetch.mock.callCount(), 0);
});


test("catalog actor context follows the DSH owner UTF-8 contract at every read boundary", async t => {
  const invalidActors = [123, true, null, ["merchant-a"], {}, "", "a ", " a", "a\u0000b", "a\u0085b", "\uD800", "\u0639".repeat(65), "\u{1F600}".repeat(33), "a".repeat(129)];
  const validActors = ["merchant-a", "\u0639".repeat(64), "\u{1F600}".repeat(32), "\uFEFFactor", "a\uFFFDb", "a b", "a".repeat(128)];
  const summary = { storeId: "store-a", totalOffers: 0, publishedOffers: 0, availableOffers: 0, unavailableOffers: 0, stockoutOffers: 0 };
  const history = { storeId: "store-a", offerId: "of-a", entries: [] };
  const reads = [
    actor => parseMerchantCatalogPage({ ...page, actorId: actor }, actor, "store-a"),
    actor => parseMerchantInventorySummary({ ...summary, actorId: actor }, actor, "store-a"),
    actor => parseMerchantCatalogDraftHistory({ ...history, actorId: actor }, actor, "store-a", "of-a"),
  ];
  for (const actor of validActors) for (const read of reads) assert.equal(read(actor).actorId, actor);
  for (const actor of invalidActors) for (const read of reads) assert.throws(() => read(actor), { status: 502, code: "OWNER_RESPONSE_INVALID" });
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("invalid actor must not dispatch"));
  for (const actor of invalidActors) {
    await assert.rejects(listMerchantCatalog("http://127.0.0.1:3202", "store-a", actor, fixtureBearer), { status: 400, code: "INVALID_REQUEST" });
    await assert.rejects(readMerchantInventorySummary("http://127.0.0.1:3202", "store-a", actor, fixtureBearer), { status: 400, code: "INVALID_REQUEST" });
    await assert.rejects(readMerchantCatalogDraftHistory("http://127.0.0.1:3202", "store-a", "of-a", actor, fixtureBearer), { status: 400, code: "INVALID_REQUEST" });
  }
  assert.equal(fetch.mock.callCount(), 0);
});


test("catalog resource selectors and search cannot coerce caller values", async t => {
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("invalid scope must not dispatch"));
  const origin = "http://127.0.0.1:3202", actor = "merchant-a", bearer = fixtureBearer;
  for (const invalid of [123, null, ["store-a"], { toString: () => "store-a" }, "", "store-a/foreign"]) {
    assert.throws(() => parseMerchantCatalogPage({ ...page, storeId: invalid, items: [] }, actor, invalid), { status: 502 });
    await assert.rejects(listMerchantCatalog(origin, invalid, actor, bearer), { status: 400 });
    await assert.rejects(createMerchantCatalogDraft(origin, invalid, bearer, draftCommand), { status: 400 });
    await assert.rejects(updateMerchantCatalogDraft(origin, "store-a", invalid, bearer, edited), { status: 400 });
    await assert.rejects(readMerchantInventorySummary(origin, invalid, actor, bearer), { status: 400 });
    await assert.rejects(readMerchantCatalogDraftHistory(origin, "store-a", invalid, actor, bearer), { status: 400 });
  }
  for (const invalid of [42, null, ["of-a"], { toString: () => "of-a" }]) {
    await assert.rejects(listMerchantCatalog(origin, "store-a", actor, bearer, { cursor: invalid }), { status: 400 });
    await assert.rejects(listMerchantCatalog(origin, "store-a", actor, bearer, { query: invalid }), { status: 400 });
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("catalog page admission binds owner rows and continuation to the requested keyset", async t => {
  const second = { ...offer, id: "of-b" };
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(page, { headers: { "Cache-Control": "no-store" } }));
  const read = options => listMerchantCatalog("http://127.0.0.1:3202", "store-a", "merchant-a", fixtureBearer, options);
  for (const [body, options] of [
    [page, { cursor: "of-a", limit: 1 }],
    [page, { cursor: "of-b", limit: 1 }],
    [{ ...page, items: [offer, second] }, { limit: 1 }],
    [{ ...page, nextCursor: "of-a" }, { limit: 2 }],
    [{ ...page, items: Array.from({ length: 21 }, (_, i) => ({ ...offer, id: "of-" + String(i).padStart(2, "0") })) }, {}],
  ]) {
    fetch.mock.mockImplementation(async () => Response.json(body, { headers: { "Cache-Control": "no-store" } }));
    await assert.rejects(read(options), { status: 502, code: "OWNER_RESPONSE_INVALID" });
  }
  const full = { ...page, items: [second], nextCursor: "of-b" };
  fetch.mock.mockImplementation(async () => Response.json(full, { headers: { "Cache-Control": "no-store" } }));
  assert.deepEqual(await read({ cursor: "of-a", limit: 1 }), full);
  const empty = { ...page, items: [] };
  fetch.mock.mockImplementation(async () => Response.json(empty, { headers: { "Cache-Control": "no-store" } }));
  assert.deepEqual(await read({ cursor: "of-b", limit: 1 }), empty);
});

test("catalog transports a complete bounded fifty-row Unicode owner page", async () => {
  const body = { ...page, items: Array.from({ length: 50 }, (_, i) => ({
    ...offer, id: "of-" + String(i).padStart(2, "0"), name: "\u{1F600}".repeat(160),
    productId: `p-${"\u{1F600}".repeat(126)}`, variantId: `v-${"\u{1F680}".repeat(126)}`,
  })) };
  assert.ok(Buffer.byteLength(JSON.stringify(body)) > 32 * 1024);
  const calls = [];
  const server = createServer((req, res) => {
    calls.push(req.url);
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const origin = "http://127.0.0.1:" + server.address().port;
    assert.deepEqual(await listMerchantCatalog(origin, "store-a", "merchant-a", fixtureBearer, {
      limit: 50, signal: AbortSignal.timeout(3000),
    }), body);
    assert.deepEqual(calls, ["/v1/stores/store-a/catalog?limit=50"]);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});
test("catalog owner projection admits only exact database stock and revision domains", () => {
  for (const invalid of [
    { stockUnits: 2147483648 }, { stockUnits: -1 }, { stockUnits: 0.5 },
    { draftVersion: 0 }, { draftVersion: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    assert.throws(() => parseMerchantCatalogPage({ ...page, items: [{ ...offer, ...invalid }] }, "merchant-a", "store-a"), { message: "OWNER_RESPONSE_INVALID" });
  }
  const terminal = { ...offer, stockUnits: 2147483647, draftVersion: Number.MAX_SAFE_INTEGER, draftEditable: false };
  assert.deepEqual(parseMerchantCatalogPage({ ...page, items: [terminal] }, "merchant-a", "store-a").items, [terminal]);
});

test("catalog projection requires the original owner edit decision; inactive is not proof of creation", () => {
  const denied = { ...offer, draftEditable: false };
  assert.deepEqual(parseMerchantCatalogPage({ ...page, items: [denied] }, "merchant-a", "store-a").items, [denied]);
  const { draftEditable, ...missing } = offer;
  assert.equal(draftEditable, true);
  for (const row of [missing, { ...offer, draftEditable: "true" }, { ...offer, draftEditable: null }]) {
    assert.throws(() => parseMerchantCatalogPage({ ...page, items: [row] }, "merchant-a", "store-a"), { code: "OWNER_RESPONSE_INVALID" });
  }
});

test("catalog history rejects sparse arrays instead of reporting incomplete owner history as valid", () => {
  const history = { actorId: "merchant-a", storeId: "store-a", offerId: "of-a", entries: Array(1) };
  assert.throws(() => parseMerchantCatalogDraftHistory(history, "merchant-a", "store-a", "of-a"), { code: "OWNER_RESPONSE_INVALID" });
});

test("merchant catalog wire admission never invokes accessors or accepts changing owner fields", () => {
  let reads = 0;
  const row = { ...offer, get storeId() { reads++; return "store-a"; } };
  assert.throws(() => parseMerchantCatalogPage({ ...page, items: [row] }, "merchant-a", "store-a"), { code: "OWNER_RESPONSE_INVALID" });
  assert.equal(reads, 0);
  const raw = clone(page);
  const admitted = parseMerchantCatalogPage(raw, "merchant-a", "store-a");
  raw.items[0].storeId = "store-b";
  assert.equal(admitted.items[0].storeId, "store-a");
});

test("draft writers reject accessor and extra-field inputs without dispatch", async t => {
  let reads = 0;
  const input = { ...draftCommand, get name() { reads++; return draftCommand.name; } };
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("invalid wire input dispatched"));
  for (const bad of [input, { ...draftCommand, actorId: "foreign" }]) {
    assert.equal(validMerchantCatalogDraft(bad), false);
    await assert.rejects(createMerchantCatalogDraft("http://127.0.0.1:3202", "store-a", fixtureBearer, bad), { code: "INVALID_STORE_DRAFT" });
  }
  assert.equal(reads, 0);
  assert.equal(fetch.mock.callCount(), 0);
});

test("catalog read binds receipt to dispatched selectors despite caller mutation", async t => {
  const options = { limit: 20, status: "published" };
  const fetch = t.mock.method(globalThis, "fetch", async (url) => {
    assert.match(url, /status=published/);
    options.status = "unpublished";
    return Response.json(page, { headers: { "Cache-Control": "no-store" } });
  });
  await assert.rejects(listMerchantCatalog("http://127.0.0.1:3202", "store-a", "merchant-a", fixtureBearer, options), { code: "OWNER_RESPONSE_INVALID" });
  assert.equal(fetch.mock.callCount(), 1);
});
test("catalog read rejects accessor selectors without evaluating or dispatching them", async t => {
  let reads = 0;
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("invalid selector dispatched"));
  await assert.rejects(listMerchantCatalog("http://127.0.0.1:3202", "store-a", "merchant-a", fixtureBearer, {
    get status() { reads++; return "unpublished"; },
  }), { code: "INVALID_REQUEST" });
  assert.equal(reads, 0);
  assert.equal(fetch.mock.callCount(), 0);
});

test("prepared catalog selectors and draft commands retain the admitted request across session waits", async () => {
  const { prepareMerchantCatalogPage, prepareMerchantCatalogDraft, prepareMerchantCatalogDraftEdit,
    parseMerchantCatalogDraftResult, parseMerchantCatalogDraftEditResult } = await import("./merchant-catalog.ts");
  const options = { status: "published", limit: 20 };
  const create = { ...draftCommand };
  const edit = { ...edited };
  const captured = prepareMerchantCatalogPage("merchant-a", "store-a", options);
  const createCommand = prepareMerchantCatalogDraft(create);
  const editCommand = prepareMerchantCatalogDraftEdit(edit);
  options.status = "unpublished";
  create.priceYer = "999";
  edit.expectedVersion = 9;
  assert.ok(Object.isFrozen(captured) && Object.isFrozen(createCommand) && Object.isFrozen(editCommand));
  assert.throws(() => parseMerchantCatalogPage(page, "merchant-a", "store-a", captured), { code: "OWNER_RESPONSE_INVALID" });
  assert.deepEqual(parseMerchantCatalogDraftResult({ offer: draftOffer, replay: false }, "store-a", createCommand), { offer: draftOffer, replay: false });
  assert.deepEqual(parseMerchantCatalogDraftEditResult({ offer: editedOffer, replay: false }, "store-a", "of-new", editCommand), { offer: editedOffer, replay: false });
  assert.throws(() => prepareMerchantCatalogDraft({ ...create, unexpected: true }), { code: "INVALID_STORE_DRAFT" });
  assert.throws(() => prepareMerchantCatalogDraftEdit({ ...edit, expectedVersion: 0 }), { code: "INVALID_STORE_DRAFT" });
});
test("catalog history rejects changing or unexpected options before owner dispatch", async t => {
  let reads = 0;
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("invalid history options dispatched"));
  for (const options of [{ get limit() { reads++; return 20; } }, { actorId: "merchant-b" }]) {
    await assert.rejects(readMerchantCatalogDraftHistory("http://127.0.0.1:3202", "store-a", "of-a", "merchant-a", fixtureBearer, options), { code: "INVALID_REQUEST" });
  }
  assert.equal(reads, 0);
  assert.equal(fetch.mock.callCount(), 0);
});

test("catalog search preserves every admitted raw selector for DSH normalization", async t => {
  const seen = [];
  t.mock.method(globalThis, "fetch", async url => {
    seen.push(new URL(url).searchParams.get("q"));
    return Response.json(page, { headers: { "Cache-Control": "no-store" } });
  });
  const terms = ["\uFEFF", "\uFEFFقهوة\uFEFF", "\u0085\u2003", " \u{1F600}%_ ", ""];
  for (const query of terms) {
    await listMerchantCatalog("http://127.0.0.1:3202", "store-a", "merchant-a", fixtureBearer, { query });
  }
  await listMerchantCatalog("http://127.0.0.1:3202", "store-a", "merchant-a", fixtureBearer);
  assert.deepEqual(seen, [...terms, null]);
});

test("draft creation rejects contradictory HTTP success receipts without retry", async t => {
  let status = 200;
  let replay = false;
  const fetch = t.mock.method(globalThis, "fetch", async (_url, init) => {
    assert.deepEqual(JSON.parse(init.body), draftCommand);
    return Response.json({ offer: draftOffer, replay }, { status, headers: { "Cache-Control": "no-store" } });
  });
  const create = () => createMerchantCatalogDraft("http://127.0.0.1:3202", "store-a", fixtureBearer, draftCommand);
  await assert.rejects(create, { code: "OPERATION_RESULT_UNKNOWN" });
  status = 201; replay = true;
  await assert.rejects(create, { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(fetch.mock.callCount(), 2);
});

test("shared variants use owner-bound keyset, never a Store peer's offer", async t => {
  const { listMerchantSharedVariants, parseMerchantSharedCatalogPage } = await import("./merchant-catalog.ts");
  const row = { productId:"shared-a", variantId:"variant-a", name:"Rice", offerId:null };
  const first = { actorId:"merchant-a",storeId:"store-a",items:[row],nextCursor:"variant-a" };
  const parse = (value,options={limit:1}) => parseMerchantSharedCatalogPage(value,"merchant-a","store-a",options);
  const parsed = parse(first);
  assert.deepEqual(parsed,first);
  row.name="changed after read";
  assert.equal(parsed.items[0].name,"Rice");
  row.name="Rice";
  for (const invalid of [
    {...first,actorId:"merchant-b"}, {...first,storeId:"store-b"}, {...first,nextCursor:"other"},
    {...first,items:[{...row,offerId:"../bad"}]}, {...first,items:[{...row,priceYer:"100"}]},
    {...first,items:[{...row,variantId:"INVALID"}]}, {...first,items:[{...row,name:" Rice"}]},
    {...first,items:[{...row,productId:""}]},
    {...first,items:[{...row,offerId:"offer-a"},{...row,variantId:"variant-b",offerId:"offer-a"}],nextCursor:"variant-b"},
  ]) assert.throws(()=>parse(invalid,{limit:invalid.items.length}),{code:"OWNER_RESPONSE_INVALID"});
  assert.throws(()=>parse(first,{limit:1,cursor:"variant-a"}),{code:"OWNER_RESPONSE_INVALID"});
  assert.throws(()=>parse(first,{limit:1,status:"published"}),{code:"OWNER_RESPONSE_INVALID"});
  const attached = {...first,items:[{...row,offerId:"offer-a"}]};
  assert.deepEqual(parse(first,{limit:1,status:"not-offered"}),first);
  assert.deepEqual(parse(attached,{limit:1,status:"offered"}),attached);
  assert.throws(()=>parse(first,{limit:1,status:"offered"}),{code:"OWNER_RESPONSE_INVALID"});
  assert.throws(()=>parse(attached,{limit:1,status:"not-offered"}),{code:"OWNER_RESPONSE_INVALID"});
  let calls=0;
  t.mock.method(globalThis,"fetch",async (url,init)=>{
    calls++;
    assert.equal(new URL(url).pathname,"/v1/stores/store-a/catalog/shared-variants");
    assert.equal(new URL(url).searchParams.get("q"),"Rice%_");
    assert.equal(new URL(url).searchParams.get("status"),"not-offered");
    assert.equal(init.credentials,"omit");
    return Response.json(first,{headers:{"Cache-Control":"no-store"}});
  });
  assert.deepEqual(await listMerchantSharedVariants("http://127.0.0.1:3202","store-a","merchant-a",fixtureBearer,
    {query:"Rice%_",limit:1,status:"not-offered"}),first);
  await assert.rejects(()=>listMerchantSharedVariants("http://127.0.0.1:3202","store-a","merchant-a",fixtureBearer,{status:"published"}),{code:"INVALID_REQUEST"});
  assert.equal(calls,1);
});

test("shared attachment accepts only the original owner receipt and exact status",async t=>{
  const {attachMerchantSharedVariant,parseMerchantSharedOfferResult,prepareMerchantSharedOffer}=await import("./merchant-catalog.ts");
  const command={operationId:"attach-variant-0001",variantId:"variant-a",name:"Rice",priceYer:"100",stockUnits:7};
  const item={...offer,productId:"shared-a",variantId:command.variantId,name:command.name,priceYer:command.priceYer,
    stockUnits:command.stockUnits,productScope:"SHARED",draftEditable:false,productActive:true,variantSellable:true,requiredAttributesValid:true};
  const body={offer:item,replay:false};
  const parse=(v)=>parseMerchantSharedOfferResult(v,"store-a",command);
  assert.deepEqual(parse(body),body);
  for (const changed of [{productScope:"STORE_SCOPED"},{storeId:"store-b"},{variantId:"other"},{name:"Other"},{priceYer:"101"},
    {stockUnits:8},{draftVersion:2},{published:true},{available:true},{productActive:false},{variantSellable:false},
    {requiredAttributesValid:false},{productId:"INVALID"}]){
    assert.throws(()=>parse({...body,offer:{...item,...changed}}),{code:"OPERATION_RESULT_UNKNOWN"});
  }
  for(const invalid of [{...command,variantId:"../x"},{...command,name:" Rice"},{...command,priceYer:"0"},{...command,extra:true}]){
    assert.throws(()=>prepareMerchantSharedOffer(invalid),{code:"INVALID_STORE_DRAFT"});
  }
  let status=201,replay=false,calls=0;
  t.mock.method(globalThis,"fetch",async (url,init)=>{
    calls++;
    assert.equal(new URL(url).pathname,"/v1/stores/store-a/catalog/shared-offers");
    assert.equal(init.method,"POST");
    assert.deepEqual(JSON.parse(init.body),command);
    return Response.json(status===409?{code:"SHARED_OFFER_EXISTS"}:{offer:item,replay},{status,headers:{"Cache-Control":"no-store"}});
  });
  const send=()=>attachMerchantSharedVariant("http://127.0.0.1:3202","store-a",fixtureBearer,command);
  assert.deepEqual(await send(),body);
  status=200;
  await assert.rejects(send,{code:"OPERATION_RESULT_UNKNOWN"});
  replay=true;
  assert.deepEqual(await send(),{offer:item,replay:true});
  status=201;
  await assert.rejects(send,{code:"OPERATION_RESULT_UNKNOWN"});
  status=409;
  await assert.rejects(send,{code:"SHARED_OFFER_EXISTS"});
  assert.equal(calls,5);
});


test("catalog owner text accepts Unicode scalar bounds", () => {
  const supplementary = String.fromCodePoint(0x1f600);
  const valid = { ...offer, productId: supplementary.repeat(128), variantId: supplementary.repeat(128), name: supplementary.repeat(160) };
  assert.deepEqual(parseMerchantCatalogPage({ ...page, items: [valid] }, "merchant-a", "store-a").items, [valid]);
});

test("catalog owner text rejects impossible PostgreSQL text and over-limit fields", async (t) => {
  const supplementary = String.fromCodePoint(0x1f600);
  for (const field of ["productId", "variantId", "name"]) {
    for (const [label, value] of [
      ["empty", ""], ["NUL", "a\u0000b"], ["lone surrogate", "a\ud800b"],
      ["over-limit", supplementary.repeat(field === "name" ? 161 : 129)],
    ]) {
      await t.test(`${field} ${label}`, () => {
        assert.throws(() => parseMerchantCatalogPage({ ...page, items: [{ ...offer, [field]: value }] }, "merchant-a", "store-a"), { code: "OWNER_RESPONSE_INVALID" });
      });
    }
  }
});

test("All Merchant Catalog browser operations retain exact owner authority and receipt semantics", async t => {
  const {createBrowserMerchantCatalog}=await import("./merchant-catalog.ts");
  const {createBrowserMerchantCatalogImport}=await import("./catalog-import.ts");
  const identity="http://identity.bthwani.localhost:3211",origin="http://dsh.bthwani.localhost:3212";
  const prior=Object.getOwnPropertyDescriptor(globalThis,"location");
  Object.defineProperty(globalThis,"location",{configurable:true,value:{origin:"http://merchant.bthwani.localhost:8082"}});
  t.after(()=>prior?Object.defineProperty(globalThis,"location",prior):Reflect.deleteProperty(globalThis,"location"));
  const actorId="merchant-a",storeId="store-a",familyId="12345678-1234-4234-8234-123456789abc",successor="12345678-1234-4234-8234-123456789abd";
  const session={actorId,role:"merchant",familyId,sessionExpiresAt:new Date(Date.now()+60000).toISOString()};
  const sdk=createBrowserMerchantCatalog(identity,origin,session),run=createBrowserMerchantCatalogImport(identity,origin,session);
  const signal=()=>new AbortController().signal,grant=Buffer.alloc(68,7).toString("base64url");
  const draft={operationId:"create-draft-001",name:offer.name,priceYer:offer.priceYer,stockUnits:offer.stockUnits};
  const edit={...draft,operationId:"edit-draft-001",expectedVersion:1,stockUnits:1};
  const shared={operationId:"attach-variant-0001",variantId:"variant-a",name:"Rice",priceYer:"100",stockUnits:7};
  const attached={...offer,productId:"shared-a",variantId:shared.variantId,name:shared.name,priceYer:shared.priceYer,stockUnits:shared.stockUnits,productScope:"SHARED",draftEditable:false,productActive:true,variantSellable:true,requiredAttributesValid:true};
  const sharedPage={actorId,storeId,items:[{productId:"shared-a",variantId:"variant-a",name:"Rice",offerId:null}]};
  const summary={actorId,storeId,totalOffers:1,publishedOffers:0,availableOffers:0,unavailableOffers:0,stockoutOffers:0};
  const history={actorId,storeId,offerId:offer.id,entries:[]};
  const runId="run-0001",sourceSha256="a".repeat(64);
  const manifest={sourceSha256,rows:[{row:2,name:offer.name,priceYer:offer.priceYer,stockUnits:"1",offerId:offer.id,expectedVersion:1}]};
  const initial={actorId,storeId,runId,sourceSha256,total:1,processed:0,accepted:0,held:0,failed:0,offset:0,outcomes:[]};
  const complete={...initial,processed:1,accepted:1,outcomes:[{row:2,status:"ACCEPTED",reason:"UPDATED",offerId:offer.id,resultVersion:2}]};
  const path="/v1/stores/"+storeId;
  const rows=[
    ["listCurrentMerchantStoreCatalog","GET",path+"/catalog?limit=20&q="+encodeURIComponent("Rice"),undefined,page,200,()=>sdk.list(storeId,signal(),{limit:20,query:"Rice"})],
    ["listCurrentMerchantSharedVariants","GET",path+"/catalog/shared-variants",undefined,sharedPage,200,()=>sdk.shared(storeId,signal())],
    ["createCurrentMerchantCatalogDraft","POST",path+"/catalog",draft,{offer,replay:false},201,()=>sdk.create(storeId,draft,signal())],
    ["attachCurrentMerchantSharedVariant","POST",path+"/catalog/shared-offers",shared,{offer:attached,replay:false},201,()=>sdk.attach(storeId,shared,signal())],
    ["updateCurrentMerchantCatalogDraft","PATCH",path+"/catalog/"+offer.id,edit,{offer:{...offer,stockUnits:1,draftVersion:2},replay:false},200,()=>sdk.edit(storeId,offer.id,edit,signal())],
    ["readCurrentMerchantInventorySummary","GET",path+"/inventory-summary",undefined,summary,200,()=>sdk.inventory(storeId,signal())],
    ["readCurrentMerchantCatalogDraftHistory","GET",path+"/catalog/"+offer.id+"/draft-history?limit=20",undefined,history,200,()=>sdk.history(storeId,offer.id,signal())],
    ["readMerchantCatalogImport","GET",path+"/catalog-imports/"+runId,undefined,initial,200,()=>run(storeId,runId,"GET",signal())],
    ["startMerchantCatalogImport","PUT",path+"/catalog-imports/"+runId,manifest,initial,200,()=>run(storeId,runId,"PUT",signal(),manifest)],
    ["advanceMerchantCatalogImport","PATCH",path+"/catalog-imports/"+runId,undefined,complete,200,()=>run(storeId,runId,"PATCH",signal())],
  ];
  const json=(value,status=200)=>Response.json(value,{status,headers:{"Cache-Control":"no-store"}});
  let row,current=familyId,mode="valid",sent=0;
  t.mock.method(globalThis,"fetch",async(url,init)=>{
    if(url===identity+"/v1/browser/sessions/current")return json({enabled:true,renewalRequired:false,session:{actorId,role:"merchant",sessionExpiresAt:session.sessionExpiresAt},familyId:current});
    if(url===identity+"/v1/browser/sessions/owner-grant"){
      assert.equal(init.headers["X-Bthwani-Owner-Operation"],row[0]);
      assert.equal(init.headers["X-Session-Context"],"merchant:"+actorId+":"+familyId);
      return json({grant,expiresAt:new Date(Date.now()+15000).toISOString()});
    }
    assert.equal(url,origin+row[2]);assert.equal(init.method,row[1]);
    assert.equal(init.credentials,"omit");assert.equal(init.headers.Authorization,"Bearer "+grant);
    assert.deepEqual(init.body===undefined?undefined:JSON.parse(init.body),row[3]);
    sent++;
    if(mode==="lost")throw Error("owner reply lost");
    if(mode==="replace")current=successor;
    return json(row[4],mode==="wrong-status"?200:row[5]);
  });
  for(row of rows)assert.deepEqual((await row[6]()).value,row[4],row[0]);
  row=rows[2];mode="wrong-status";
  await assert.rejects(row[6](),{code:"OPERATION_RESULT_UNKNOWN"});
  row=rows[9];mode="lost";
  await assert.rejects(row[6](),{code:"OPERATION_RESULT_UNKNOWN"});
  mode="replace";
  await assert.rejects(row[6](),{code:"OPERATION_RESULT_UNKNOWN"});
  const count=sent;
  await assert.rejects(row[6](),{code:"SESSION_CONTEXT_CHANGED"});
  assert.equal(sent,count);
});

test("catalog admission rejects impossible positive draft edit evidence without deriving a positive owner decision", async t => {
  const contradictions = [
    { productScope: "SHARED" }, { productActive: true }, { variantSellable: true },
    { requiredAttributesValid: true }, { published: true }, { available: true },
    { draftVersion: Number.MAX_SAFE_INTEGER },
  ];
  for (const change of contradictions) {
    const invalid = { ...offer, ...change };
    const body = { ...page, items: [invalid] };
    assert.throws(() => parseMerchantCatalogPage(body, "merchant-a", "store-a"), { code: "OWNER_RESPONSE_INVALID" });
    const denied = { ...invalid, draftEditable: false };
    assert.deepEqual(parseMerchantCatalogPage({ ...page, items: [denied] }, "merchant-a", "store-a").items, [denied]);
  }
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(
    { ...page, items: [{ ...offer, published: true }] }, { headers: { "Cache-Control": "no-store" } }));
  await assert.rejects(listMerchantCatalog("http://127.0.0.1:3202", "store-a", "merchant-a", fixtureBearer), { code: "OWNER_RESPONSE_INVALID" });
  assert.equal(fetch.mock.callCount(), 1);
});

test("merchant draft, edit and shared authoring use one canonical text domain", async () => {
  const { catalogText } = await import("./catalog-admission.ts");
  const { prepareMerchantSharedOffer } = await import("./merchant-catalog.ts");
  for (const [name, canonical, valid] of [
    ["name", "name", true],
    ["\u0085name\u2003", "name", true],
    ["name\uFEFF", "name\uFEFF", true],
    ["\u{1f600}".repeat(160), "\u{1f600}".repeat(160), true],
    ["\u{1f600}".repeat(161), "", false],
    ["\u0085", "", false], ["a\u0000b", "", false], ["a\u0081b", "", false], ["a\ud800b", "", false],
  ]) {
    const draft = { ...draftCommand, name };
    const edit = { ...edited, name };
    const shared = { ...draft, variantId: "variant-a" };
    assert.equal(validMerchantCatalogDraft(draft), valid);
    assert.equal(validMerchantCatalogDraftEdit(edit), valid);
    assert.equal(catalogText(canonical, 160), valid);
    if (valid && name === canonical) assert.equal(prepareMerchantSharedOffer(shared).name, name);
    else assert.throws(() => prepareMerchantSharedOffer(shared));
  }
});
