import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DshPublicError, estimatePublicOffer, getPublicOffer, getPublicStore,
  isPublicId, listPublicCities, listPublicOffers, listPublicStores, listPublicVerticals, mergePublicPage, normalizePublicSearch, parseOfferEstimateQuantity, publicSearchInputPattern, publicStorefrontOfferUrl, publicStorefrontPath, publicStorefrontUrl,
} from "./index.ts";

test("HTML UnicodeSets PublicId pattern matches the owner admission", async () => {
  const { publicIdInputPattern } = await import("./index.ts");
  assert.equal(typeof publicIdInputPattern, "string");
  const htmlPattern = new RegExp("^(?:" + publicIdInputPattern + ")$", "v");
  for (const id of ["a", "-", "sanaa", "market-sanaa", "a".repeat(64)]) {
    assert.equal(htmlPattern.test(id), true, JSON.stringify(id));
    assert.equal(isPublicId(id), true);
  }
  for (const id of ["", "a".repeat(65), "a/b", "A", "a\\b", "a\n", "\u00E9", "\uD800"]) {
    assert.equal(htmlPattern.test(id), false, JSON.stringify(id));
    assert.equal(isPublicId(id), false);
  }
  for (let code = 0; code < 128; code++) {
    const id = "a" + String.fromCharCode(code) + "9";
    assert.equal(htmlPattern.test(id), isPublicId(id), JSON.stringify(id));
  }
});

test("canonical public Store path and URL use the owner string contract without private context", () => {
  for (const id of ["market-sanaa", "shop-42", "store-1", "a", "-", "a".repeat(64)]) {
    assert.equal(isPublicId(id), true);
    assert.equal(publicStorefrontPath(id), `/storefront/${id}`);
    assert.equal(publicStorefrontUrl(id), null);
    for (const origin of ["https://customer.example", "http://localhost:18101", "http://127.0.0.1:18101"]) {
      assert.equal(publicStorefrontUrl(id, origin), `${origin}/storefront/${id}`);
    }
  }
  for (const id of ["", "../danger", "UPPER", " a", "%2F", "a/b", "a\b", "a".repeat(65)]) {
    assert.equal(isPublicId(id), false);
    assert.equal(publicStorefrontPath(id), null);
    assert.equal(publicStorefrontUrl(id, "https://customer.example"), null);
  }
  for (const origin of [
    "", "http://customer.example", "https://customer.example.evil/path",
    "https://customer.example/?redirect=https://evil.example",
    "https://user:password@customer.example", "https://customer.example#h",
    "javascript:alert(1)", "//customer.example", "https://customer.example/?",
    "https://customer.example/#",
  ]) assert.equal(publicStorefrontUrl("shop-42", origin), null, origin);
});

test("public storefront admission never coerces malformed identifiers or origins", () => {
  let coercions = 0;
  const object = { toString() { coercions++; return "store-a"; } };
  for (const id of [null, undefined, 123, true, ["store-a"], object, Symbol("store-a")]) {
    assert.equal(isPublicId(id), false);
    assert.equal(publicStorefrontPath(id), null);
    assert.equal(publicStorefrontUrl(id, "https://customer.example"), null);
  }
  for (const origin of [["https://customer.example"], new URL("https://customer.example"), {
    toString() { coercions++; return "https://customer.example"; },
  }]) assert.equal(publicStorefrontUrl("store-a", origin), null);
  assert.equal(coercions, 0);
});

const base = "http://127.0.0.1:3202";
const store = Object.freeze({
  id: "market-sanaa", name: "متجر أ", cityId: "sanaa", verticalId: "grocery",
  orderabilityStatus: "OPERATIONALLY_UNAVAILABLE", orderingAvailable: false,
});
const offer = Object.freeze({
  id: "of-flour", storeId: store.id, name: "دقيق",
  variantId: "v-p-flour", priceYer: 1200, available: true,
});
const json = (value, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
});
const rejectsAs = (request, status, code) =>
  assert.rejects(request, error => error instanceof DshPublicError &&
    error.status === status && error.code === code);

async function withFetch(fetcher, run) {
  const original = globalThis.fetch;
  globalThis.fetch = fetcher;
  try { return await run(); } finally { globalThis.fetch = original; }
}

test("public withdrawal is definitive at headers, even when the JSON body never completes", async t => {
  const calls = [
    signal => listPublicCities(base, { signal }),
    signal => listPublicVerticals(base, "sanaa", { signal }),
    signal => listPublicStores(base, "sanaa", { signal }),
    signal => getPublicStore(base, store.id, signal),
    signal => listPublicOffers(base, store.id, { signal }),
    signal => getPublicOffer(base, store.id, offer.id, signal),
    signal => estimatePublicOffer(base, store.id, offer.id, 1, signal),
  ];
  for (const [index, call] of calls.entries()) {
    await t.test(String(index), async () => {
      const controller = new AbortController();
      let pulls = 0;
      let cancellations = 0;
      const body = new ReadableStream({
        pull() {
          pulls++;
          controller.abort();
          return new Promise(() => {});
        },
        cancel() { cancellations++; },
      }, { highWaterMark: 0 });
      await withFetch(async () => new Response(body, {
        status: 404,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      }), () => rejectsAs(() => call(controller.signal), 404, "NOT_FOUND"));
      assert.equal(pulls, 0);
      assert.equal(cancellations, 1);
      assert.equal(body.locked, false);
    });
  }
});

test("an Offer estimate requires an uncached response bound to the requested Store, Offer and quantity", async () => {
  const estimate = { storeId: store.id, offerId: offer.id, variantId: offer.variantId,
    quantity: 2, unitYer: "9223372036854775807", subtotalYer: "18446744073709551614" };
  const call = (quantity = 2) => estimatePublicOffer(base, store.id, offer.id, quantity);
  let response = estimate;
  let cache = "no-store";
  await withFetch(async (url, init) => {
    assert.equal(url, `${base}/v1/public/stores/${store.id}/offers/${offer.id}/estimate?quantity=2`);
    assert.equal(init.credentials, "omit");
    return Response.json(response, { headers: { "Cache-Control": cache } });
  }, async () => {
    assert.deepEqual(await call(), estimate);
    for (const override of [{ storeId: "other" }, { offerId: "other" }, { quantity: 1 }, { subtotalYer: "3" }, { stock: 9 }]) {
      response = { ...estimate, ...override };
      await rejectsAs(() => call(), 502, "OWNER_RESPONSE_INVALID");
    }
    response = estimate;
    cache = "public, max-age=60";
    await rejectsAs(() => call(), 502, "OWNER_RESPONSE_INVALID");
    await rejectsAs(() => call(2147483648), 400, "INVALID_REQUEST");
  });
});

test("the DSH read client rejects missing, malformed, unsafe and credentialed endpoints", async () => {
  let calls = 0;
  await withFetch(async () => { calls++; return json(store); }, async () => {
    await rejectsAs(() => getPublicStore("", store.id), 0, "DSH_ENDPOINT_NOT_CONFIGURED");
    await rejectsAs(() => getPublicStore("not a URL", store.id), 0, "DSH_ENDPOINT_INVALID");
    await rejectsAs(() => getPublicStore("http://public.example", store.id), 0, "DSH_ENDPOINT_UNSAFE");
    await rejectsAs(() => getPublicStore("https://user:secret@example.com", store.id), 0, "DSH_ENDPOINT_UNSAFE");
  });
  assert.equal(calls, 0, "unsafe endpoints must never reach the network");
});

test("published marketplace pages preserve scoped city, cursor, limit and allowlisted store shape", async () => {
  let requested;
  await withFetch(async (url, options) => {
    requested = { url: new URL(url), options };
    return json({ items: [store, { ...store, id: "market-sanaa-b" }], nextCursor: "opaque-next", revision: 7 });
  }, async () => {
    const page = await listPublicStores(base, "sanaa", { cursor: "opaque-current", limit: 2 });
    assert.deepEqual(page, { items: [store, { ...store, id: "market-sanaa-b" }], nextCursor: "opaque-next", revision: 7 });
  });
  assert.equal(requested.url.pathname, "/v1/public/stores");
  assert.equal(requested.url.searchParams.get("city_id"), "sanaa");
  assert.equal(requested.url.searchParams.get("cursor"), "opaque-current");
  assert.equal(requested.url.searchParams.get("limit"), "2");
  assert.equal(requested.options.headers.Accept, "application/json");
});

test("public DSH verticals are owner-sourced, city-scoped and strictly checked", async () => {
  const categories = [{ id: "grocery", storeCount: 2 }, { id: "pharmacy", storeCount: 1 }];
  let requests = 0;
  await withFetch(async url => {
    requests++;
    const parsed = new URL(url);
    assert.equal(parsed.pathname, "/v1/public/verticals");
    assert.equal(parsed.searchParams.get("city_id"), "sanaa");
    assert.equal(parsed.searchParams.get("limit"), "2");
    assert.equal(parsed.searchParams.get("cursor"), "second");
    return json({ items: categories, nextCursor: "next-page", revision: 3 });
  }, async () => {
    const result = await listPublicVerticals(base, "sanaa", { limit: 2, cursor: "second" });
    assert.equal(result.items[0].storeCount, 2);
    assert.equal(result.nextCursor, "next-page");
  });
  assert.equal(requests, 1);
  let blockedCalls = 0;
  await withFetch(async () => { blockedCalls++; return json({ items: categories, revision: 3 }); }, async () => {
    for (const cityId of ["", "../sanaa", "SANAA"]) {
      await rejectsAs(() => listPublicVerticals(base, cityId), 400, "INVALID_CITY");
    }
    for (const limit of [0, 51, 1.2]) {
      await rejectsAs(() => listPublicVerticals(base, "sanaa", { limit }), 400, "INVALID_LIMIT");
    }
    await rejectsAs(() => listPublicVerticals(base, "sanaa", { cursor: "../private" }), 400, "INVALID_CURSOR");
  });
  assert.equal(blockedCalls, 0);
  for (const item of [
    { id: "grocery", storeCount: 0 }, { id: "grocery", storeCount: -1 },
    { id: "grocery", storeCount: "2" }, { id: "grocery", storeCount: 1.3 },
    { id: "PRIVATE", storeCount: 2 }, { id: "grocery", storeCount: 2, privateOwner: "secret" },
  ]) {
    await withFetch(async () => json({ items: [item], revision: 3 }),
      () => rejectsAs(() => listPublicVerticals(base, "sanaa"), 502, "OWNER_RESPONSE_INVALID"));
  }
  await withFetch(async () => json({ items: categories, revision: 3 }),
    () => rejectsAs(() => listPublicVerticals(base, "sanaa", { limit: 1 }), 502, "OWNER_RESPONSE_INVALID"));
});

test("Store search is encoded as owner query text and preserves page scope", async () => {
  const query = "متجر & %_";
  await withFetch(async (url) => {
    const parsed = new URL(url);
    assert.equal(parsed.searchParams.get("q"), query);
    assert.equal(parsed.searchParams.get("city_id"), "sanaa");
    assert.equal(parsed.searchParams.get("cursor"), "search-page");
    return json({ items: [store], revision: 7 });
  }, async () => {
    assert.deepEqual((await listPublicStores(base, "sanaa", { query, cursor: "search-page" })).items, [store]);
  });
});

test("Store vertical filtering is validated, forwarded and checked at the DSH trust boundary", async () => {
  let calls = 0;
  await withFetch(async (url) => {
    calls++;
    const parsed = new URL(url);
    assert.equal(parsed.searchParams.get("city_id"), "sanaa");
    assert.equal(parsed.searchParams.get("vertical_id"), "grocery");
    assert.equal(parsed.searchParams.get("cursor"), "scoped-page");
    return json({ items: [store], revision: 11 });
  }, async () => {
    const response = await listPublicStores(base, "sanaa", { verticalId: "grocery", cursor: "scoped-page" });
    assert.deepEqual(response.items, [store]);
    for (const verticalId of ["../other", "PHARMACY", "a".repeat(65), ""]) {
      await rejectsAs(() => listPublicStores(base, "sanaa", { verticalId }), 400, "INVALID_VERTICAL");
    }
  });
  assert.equal(calls, 1, "invalid verticals cannot trigger owner reads");
  await withFetch(async () => json({ items: [{ ...store, verticalId: "pharmacy" }], revision: 11 }),
    () => rejectsAs(() => listPublicStores(base, "sanaa", { verticalId: "grocery" }), 502, "OWNER_RESPONSE_INVALID"));
});

test("Store search rejects invalid wire text before any network request", async () => {
  let calls = 0;
  await withFetch(async () => { calls++; return json({ items: [], revision: 1 }); }, async () => {
    for (const query of ["a".repeat(81), " ".repeat(81), ` ${"a".repeat(80)}`, "a\u0000b", "\ud800"]) {
      await rejectsAs(() => listPublicStores(base, "sanaa", { query }), 400, "INVALID_SEARCH");
    }
  });
  assert.equal(calls, 0);
});

test("Store search accepts 80 Unicode code points without splitting surrogate pairs", async () => {
  const query = "😀".repeat(80);
  await withFetch(async (url) => {
    assert.equal(new URL(url).searchParams.get("q"), query);
    return json({ items: [], revision: 1 });
  }, () => listPublicStores(base, "sanaa", { query }));
});

test("Offer text search preserves Store, query and pagination in the owner request", async () => {
  const query = "دقيق & %_";
  await withFetch(async (url) => {
    const parsed = new URL(url);
    assert.equal(parsed.pathname, `/v1/public/stores/${store.id}/offers`);
    assert.equal(parsed.searchParams.get("q"), query);
    assert.equal(parsed.searchParams.get("cursor"), "offer-next");
    assert.equal(parsed.searchParams.get("limit"), "2");
    return json({ items: [offer], revision: 7 });
  }, async () => {
    assert.deepEqual((await listPublicOffers(base, store.id, { query, cursor: "offer-next", limit: 2 })).items, [offer]);
  });
});

test("Offer search uses the same 80-code-point wire validation as Store search", async () => {
  let calls = 0;
  await withFetch(async (url) => {
    calls++;
    assert.equal(new URL(url).searchParams.get("q"), "😀".repeat(80));
    return json({ items: [], revision: 1 });
  }, async () => {
    for (const query of ["a".repeat(81), " ".repeat(81), ` ${"a".repeat(80)}`, "a\u0000b", "\ud800", "\udfff"]) {
      await rejectsAs(() => listPublicOffers(base, store.id, { query }), 400, "INVALID_SEARCH");
    }
    await listPublicOffers(base, store.id, { query: "😀".repeat(80) });
  });
  assert.equal(calls, 1, "invalid wire text must fail before network access");
});

test("DIRECT linked detail is read without claiming marketplace listing", async () => {
  await withFetch(async (url) => {
    assert.equal(new URL(url).pathname, "/v1/public/stores/direct-sanaa");
    return json({ ...store, id: "direct-sanaa" });
  }, async () => assert.equal((await getPublicStore(base, "direct-sanaa")).id, "direct-sanaa"));
});

test("public detail only accepts a Store description in the requested profile projection", async () => {
  const description = "وصف المتجر للعامة";
  await withFetch(async url => {
    assert.equal(new URL(url).search, "?profile=1");
    return json({ ...store, description });
  }, async () => assert.equal((await getPublicStore(base, store.id, undefined, { includeProfile: true })).description, description));
  await withFetch(async () => json({ ...store, description }),
    () => rejectsAs(() => getPublicStore(base, store.id), 502, "OWNER_RESPONSE_INVALID"));
  await withFetch(async () => json({ ...store, description: "ز".repeat(1001) }),
    () => rejectsAs(() => getPublicStore(base, store.id, undefined, { includeProfile: true }), 502, "OWNER_RESPONSE_INVALID"));
  await withFetch(async () => json({ ...store, description, ownerActorId: "private" }),
    () => rejectsAs(() => getPublicStore(base, store.id, undefined, { includeProfile: true }), 502, "OWNER_RESPONSE_INVALID"));
});

test("public profile refusal never retries with a weaker owner projection", async () => {
  for (const [status, error] of [[400, "INVALID_REQUEST"], [404, "NOT_FOUND"], [503, "OWNER_READ_FAILED"]]) {
    const queries = [];
    await withFetch(async url => {
      const search = new URL(url).search;
      queries.push(search);
      return search ? json({ error }, status) : json(store);
    }, () => rejectsAs(() => getPublicStore(base, store.id, undefined, { includeProfile: true }), status, error));
    assert.deepEqual(queries, ["?profile=1"]);
  }
});

test("owner 409 stale cursor and other explicit owner errors propagate safely", async () => {
  await withFetch(async () => json({ error: "STALE_CURSOR" }, 409),
    () => rejectsAs(() => listPublicStores(base, "sanaa", { cursor: "outdated" }), 409, "STALE_CURSOR"));
  await withFetch(async () => new Response("unparseable", { status: 503, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } }),
    () => rejectsAs(() => getPublicStore(base, store.id), 503, "OWNER_READ_FAILED"));
});

test("network errors are normalized and pre-aborted callers never dispatch", async () => {
  await withFetch(async () => { throw new Error("private transport details"); },
    () => rejectsAs(() => getPublicStore(base, store.id), 0, "OWNER_NETWORK_UNAVAILABLE"));
  const controller = new AbortController();
  controller.abort();
  let dispatched = false;
  await withFetch(async () => { dispatched = true; throw new Error("unexpected dispatch"); },
    () => rejectsAs(() => getPublicStore(base, store.id, controller.signal), 0, "OWNER_RESPONSE_STALE"));
  assert.equal(dispatched, false);
});

test("invalid owner JSON or an invalid page envelope fails closed", async () => {
  await withFetch(async () => new Response("not-json", { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } }),
    () => rejectsAs(() => getPublicStore(base, store.id), 502, "OWNER_RESPONSE_INVALID"));
  for (const value of [
    null, [], { items: {}, revision: 1 },
    { items: [], revision: 1.5 },
    { items: [], revision: 2, nextCursor: { unsafe: true } },
    { items: [{ ...store, orderingAvailable: true }], revision: 1 },
    { items: [{ ...store, orderabilityStatus: "UNREVIEWED" }], revision: 1 },
  ]) {
    await withFetch(async () => json(value),
      () => rejectsAs(() => listPublicStores(base, "sanaa"), 502, "OWNER_RESPONSE_INVALID"));
  }
});

test("Offer reads preserve integer YER prices and reject drafts or forged availability", async () => {
  await withFetch(async (url) => {
    assert.equal(new URL(url).pathname, "/v1/public/stores/market-sanaa/offers");
    return json({ items: [offer], revision: 4 });
  }, async () => {
    const response = await listPublicOffers(base, store.id);
    assert.equal(response.items[0].priceYer, 1200);
  });
  await withFetch(async () => json({
    items: [{ ...offer, priceYer: "9223372036854775807" }], revision: 4,
  }), async () => {
    const response = await listPublicOffers(base, store.id);
    assert.equal(response.items[0].priceYer, "9223372036854775807");
  });
  for (const value of [
    { ...offer, priceYer: 0 }, { ...offer, priceYer: -1 },
    { ...offer, priceYer: 100.4 }, { ...offer, priceYer: Number.MAX_SAFE_INTEGER + 1 },
    { ...offer, priceYer: "9007199254740991" }, { ...offer, priceYer: "9223372036854775808" },
    { ...offer, priceYer: "09".repeat(9) },
    { ...offer, available: false }, { ...offer, variantId: null },
  ]) {
    await withFetch(async () => json({ items: [value], revision: 1 }),
      () => rejectsAs(() => listPublicOffers(base, store.id), 502, "OWNER_RESPONSE_INVALID"));
  }
});

test("a public Store response cannot cross the requested Store or city scope", async () => {
  await withFetch(async () => json({ ...store, id: "market-aden" }),
    () => rejectsAs(() => getPublicStore(base, store.id), 502, "OWNER_RESPONSE_INVALID"));
  await withFetch(async () => json({ items: [{ ...store, cityId: "aden" }], revision: 1 }),
    () => rejectsAs(() => listPublicStores(base, "sanaa"), 502, "OWNER_RESPONSE_INVALID"));
});

test("an Offer page cannot inject another Store's Offers into the selected Store", async () => {
  await withFetch(async () => json({ items: [offer, { ...offer, id: "other-offer", storeId: "market-aden" }], revision: 1 }),
    () => rejectsAs(() => listPublicOffers(base, store.id), 502, "OWNER_RESPONSE_INVALID"));
});

test("owner request carries an active bounded transport signal", async () => {
  const controller = new AbortController();
  await withFetch(async (_url, options) => {
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(options.signal.aborted, false);
    return json(store);
  }, async () => {
    const result = await getPublicStore(base, store.id, controller.signal);
    assert.equal(result.id, store.id);
  });
});

test("public successful reads require JSON media type and bounded response size", async () => {
  for (const headers of [{ "Content-Type": "text/html", "Cache-Control": "no-store" }, { "Cache-Control": "no-store" }]) {
    await withFetch(async () => new Response(JSON.stringify(store), { status: 200, headers }),
      () => rejectsAs(() => getPublicStore(base, store.id), 502, "OWNER_RESPONSE_INVALID"));
  }
  await withFetch(async () => new Response(JSON.stringify(store) + " ".repeat(70000), {
    status: 200, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  }), () => rejectsAs(() => getPublicStore(base, store.id), 502, "OWNER_RESPONSE_INVALID"));
  await withFetch(async () => new Response(JSON.stringify(store), {
    status: 200, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "Content-Length": "70000" },
  }), () => rejectsAs(() => getPublicStore(base, store.id), 502, "OWNER_RESPONSE_INVALID"));
  await withFetch(async () => new Response(JSON.stringify(store), {
    status: 200, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  }), async () => assert.equal((await getPublicStore(base, store.id)).id, store.id));
});

test("an owner response arriving after a context switch cannot revive a cancelled public read", async () => {
  const controller = new AbortController();
  await withFetch(async () => {
    controller.abort();
    return json(store);
  }, () => rejectsAs(() => getPublicStore(base, store.id, controller.signal), 0, "OWNER_RESPONSE_STALE"));
});

test("Store and Offer caller inputs reject invalid identifiers and pagination without owner access", async () => {
  let calls = 0;
  await withFetch(async () => { calls++; return json({ items: [], revision: 1 }); }, async () => {
    for (const city of ["", "SANAA", "../sanaa", "a".repeat(65), "\ud800"]) {
      await rejectsAs(() => listPublicStores(base, city), 400, "INVALID_CITY");
    }
    for (const id of ["", "Invalid", "../market", "a".repeat(65), "\ud800"]) {
      await rejectsAs(() => getPublicStore(base, id), 400, "INVALID_STORE");
      await rejectsAs(() => listPublicOffers(base, id), 400, "INVALID_STORE");
    }
    for (const options of [{ limit: 0 }, { limit: 51 }, { limit: 1.5 }, { limit: NaN }]) {
      await rejectsAs(() => listPublicStores(base, "sanaa", options), 400, "INVALID_LIMIT");
      await rejectsAs(() => listPublicOffers(base, store.id, options), 400, "INVALID_LIMIT");
    }
    for (const options of [{ cursor: "../other" }, { cursor: "a".repeat(513) }]) {
      await rejectsAs(() => listPublicStores(base, "sanaa", options), 400, "INVALID_CURSOR");
      await rejectsAs(() => listPublicOffers(base, store.id, options), 400, "INVALID_CURSOR");
    }
  });
  assert.equal(calls, 0);
});

test("Store and Offer owner pages cannot exceed the requested or default limit", async () => {
  const stores = Array.from({ length: 21 }, (_, i) => ({ ...store, id: `store-${i}` }));
  const offers = Array.from({ length: 21 }, (_, i) => ({ ...offer, id: `offer-${i}` }));
  for (const [items, call] of [
    [stores, () => listPublicStores(base, "sanaa")],
    [offers, () => listPublicOffers(base, store.id)],
  ]) {
    await withFetch(async () => json({ items, revision: 1 }),
      () => rejectsAs(call, 502, "OWNER_RESPONSE_INVALID"));
  }
  for (const [items, call] of [
    [stores.slice(0, 2), () => listPublicStores(base, "sanaa", { limit: 1 })],
    [offers.slice(0, 2), () => listPublicOffers(base, store.id, { limit: 1 })],
  ]) {
    await withFetch(async () => json({ items, revision: 1 }),
      () => rejectsAs(call, 502, "OWNER_RESPONSE_INVALID"));
  }
});

test("Store and Offer pages accept the documented 50-item maximum", async () => {
  const stores = Array.from({ length: 50 }, (_, i) => ({ ...store, id: `store-${i}` }));
  const offers = Array.from({ length: 50 }, (_, i) => ({ ...offer, id: `offer-${i}` }));
  for (const [items, call] of [
    [stores, () => listPublicStores(base, "sanaa", { limit: 50 })],
    [offers, () => listPublicOffers(base, store.id, { limit: 50 })],
  ]) {
    await withFetch(async () => json({ items, revision: 1 }), async () => {
      assert.deepEqual((await call()).items, items);
    });
  }
});

test("a late owner denial after Store/account switch is stale, never an error for the new context", async () => {
  const controller = new AbortController();
  await withFetch(async () => {
    controller.abort();
    return json({ error: "FORBIDDEN" }, 403);
  }, () => rejectsAs(() => getPublicStore(base, store.id, controller.signal), 0, "OWNER_RESPONSE_STALE"));

  const bodyAbort = new AbortController();
  await withFetch(async () => new Response(new ReadableStream({
    pull(controller) {
      bodyAbort.abort();
      controller.close();
    },
  }, { highWaterMark: 0 }), { status: 403, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } }),
  () => rejectsAs(() => getPublicStore(base, store.id, bodyAbort.signal), 0, "OWNER_RESPONSE_STALE"));
});

test("Public DSH Store browse stops an oversized streamed owner response before full consumption", async () => {
  let pulls = 0;
  let cancelled = false;
  await withFetch(async () => new Response(new ReadableStream({
    pull(controller) {
      pulls++;
      if (pulls <= 60) controller.enqueue(new Uint8Array(4096).fill(65));
      else controller.close();
    },
    cancel() { cancelled = true; },
  }), { status: 200, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } }),
  async () => rejectsAs(() => listPublicStores(base, "sanaa"), 502, "OWNER_RESPONSE_INVALID"));
  assert.ok(pulls < 60, `oversized public response consumed ${pulls} complete chunks`);
  assert.equal(cancelled, true, "public transport must cancel oversized body");
});

test("Public DSH rejects advertised oversized Store body without reading it", async () => {
  let read = false;
  await withFetch(async () => ({
    ok: true, status: 200,
    headers: new Headers({ "Content-Type": "application/json", "Cache-Control": "no-store", "Content-Length": "999999" }),
    body: { cancel: async () => {} },
    text: async () => { read = true; return JSON.stringify(store); },
  }), () => rejectsAs(() => getPublicStore(base, store.id), 502, "OWNER_RESPONSE_INVALID"));
  assert.equal(read, false);
});

test("Public DSH refuses invalid streaming UTF-8 for Store detail, while valid Unicode remains supported", async () => {
  await withFetch(async () => new Response(new Uint8Array([0xff, 0xfe]), {
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  }), () => rejectsAs(() => getPublicStore(base, store.id), 502, "OWNER_RESPONSE_INVALID"));
  await withFetch(async () => json({ ...store, name: "متجر بثواني" }), async () => {
    const result = await getPublicStore(base, store.id);
    assert.equal(result.name, "متجر بثواني");
  });
});

test("Public DSH owner error body is size-bounded and falls back to safe error code", async () => {
  let pulls = 0;
  await withFetch(async () => new Response(new ReadableStream({
    pull(controller) {
      pulls++;
      if (pulls < 10) controller.enqueue(new Uint8Array(4096).fill(65));
      else controller.close();
    },
  }), { status: 503, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } }),
  async () => rejectsAs(() => getPublicStore(base, store.id), 503, "OWNER_READ_FAILED"));
  assert.ok(pulls <= 5, `error body must be capped at 12 KB, got ${pulls} chunks`);
});

test("DSH public pages reject duplicate IDs, empty continuations and nonadvancing owner cursors", async () => {
  const cases = [
    { items: [store, store], call: () => listPublicStores(base, "sanaa") },
    { items: [offer, offer], call: () => listPublicOffers(base, store.id) },
    { items: [{ id: "grocery", storeCount: 2 }, { id: "grocery", storeCount: 2 }],
      call: () => listPublicVerticals(base, "sanaa") },
  ];
  for (const { items, call } of cases) {
    await withFetch(async () => json({ items, revision: 7 }),
      () => rejectsAs(call, 502, "OWNER_RESPONSE_INVALID"));
  }
  for (const { item, call } of [
    { item: store, call: () => listPublicStores(base, "sanaa", { cursor: "same" }) },
    { item: offer, call: () => listPublicOffers(base, store.id, { cursor: "same" }) },
    { item: { id: "grocery", storeCount: 2 },
      call: () => listPublicVerticals(base, "sanaa", { cursor: "same" }) },
  ]) {
    await withFetch(async () => json({ items: [item], revision: 7, nextCursor: "same" }),
      () => rejectsAs(call, 502, "OWNER_RESPONSE_INVALID"));
    await withFetch(async () => json({ items: [], revision: 7, nextCursor: "next" }),
      () => rejectsAs(call, 502, "OWNER_RESPONSE_INVALID"));
  }
});

test("public discovery rejects noncanonical status, enum types and price receipts", async () => {
  const estimate = { storeId: store.id, offerId: offer.id, variantId: offer.variantId,
    quantity: 2, unitYer: "9223372036854775808", subtotalYer: "18446744073709551616" };
  const cases = [
    [json({ ...store, orderabilityStatus: ["PAUSED"] }), () => getPublicStore(base, store.id)],
    [json(store, 201), () => getPublicStore(base, store.id)],
    [json({ items: [store], revision: 1 }, 202), () => listPublicStores(base, "sanaa")],
    [json({ items: [offer], revision: 1 }, 203), () => listPublicOffers(base, store.id)],
    [Response.json(estimate, { headers: { "Cache-Control": "no-store" } }),
      () => estimatePublicOffer(base, store.id, offer.id, 2)],
  ];
  for (const [response, call] of cases) {
    await withFetch(async () => response, () => rejectsAs(call, 502, "OWNER_RESPONSE_INVALID"));
  }
});

test("City directory uses canonical anonymous owner route and rejects malformed or repeated identities", async () => {
  const call = (options = {}) => listPublicCities(base, options);
  const page = { items: ["sanaa", "aden"], revision: 2, nextCursor: "more" };
  let requests = 0;
  await withFetch(async (url, init) => {
    requests++;
    const parsed = new URL(url);
    assert.equal(parsed.pathname, "/v1/public/cities");
    assert.equal(parsed.searchParams.get("limit"), "2");
    assert.equal(parsed.searchParams.get("cursor"), "earlier");
    assert.equal(init.method, "GET");
    assert.equal(init.credentials, "omit");
    assert.equal(init.redirect, "error");
    assert.equal(init.cache, "no-store");
    assert.equal(new Headers(init.headers).has("Authorization"), false);
    return json(page);
  }, async () => assert.deepEqual(await call({ limit: 2, cursor: "earlier" }), page));
  assert.equal(requests, 1);
  for (const value of [
    { ...page, items: ["sanaa", "sanaa"] },
    { ...page, items: ["SANAA"] },
    { ...page, items: [{ id: "sanaa", privateOwner: "synthetic" }] },
    { ...page, revision: Number.MAX_SAFE_INTEGER + 1 },
    { ...page, items: [], nextCursor: "more" },
    { ...page, nextCursor: "earlier" },
    { ...page, extra: true },
  ]) {
    await withFetch(async () => json(value),
      () => rejectsAs(() => call({ limit: 2, cursor: "earlier" }), 502, "OWNER_RESPONSE_INVALID"));
  }
  await withFetch(async () => assert.fail("invalid paging dispatched"), async () => {
    await rejectsAs(() => call({ limit: 51 }), 400, "INVALID_LIMIT");
    await rejectsAs(() => call({ cursor: "bad/cursor" }), 400, "INVALID_CURSOR");
  });
});

test("Public Offer arithmetic admits exact signed int64 times signed int32 maximum without rounding", async () => {
  const quantity = 2147483647;
  const unitYer = "9223372036854775807";
  const subtotalYer = (BigInt(unitYer) * BigInt(quantity)).toString();
  const receipt = { storeId: store.id, offerId: offer.id, variantId: offer.variantId, quantity, unitYer, subtotalYer };
  assert.equal(parseOfferEstimateQuantity(String(quantity)), quantity);
  for (const raw of ["0", "01", "-1", "1.0", " 1", "2147483648", "", "1e3", null]) {
    assert.equal(parseOfferEstimateQuantity(raw), null);
  }
  const call = () => estimatePublicOffer(base, store.id, offer.id, quantity);
  await withFetch(async () => Response.json(receipt, { headers: { "Cache-Control": "no-store" } }),
    async () => assert.deepEqual(await call(), receipt));
  for (const value of [
    { ...receipt, subtotalYer: (BigInt(subtotalYer) + 1n).toString() },
    { ...receipt, subtotalYer: Number(subtotalYer) },
    { ...receipt, unitYer: "9223372036854775808" },
    { ...receipt, quantity: quantity - 1 },
  ]) {
    await withFetch(async () => Response.json(value, { headers: { "Cache-Control": "no-store" } }),
      () => rejectsAs(call, 502, "OWNER_RESPONSE_INVALID"));
  }
});

test("DSH entrypoint retains one canonical error class without re-exporting internal helpers", async () => {
  const sdk = await import("./index.ts");
  const errors = await import("./owner-error.ts");
  const discovery = await import("./public-discovery.ts");
  assert.equal(sdk.DshPublicError, errors.DshPublicError);
  assert.equal(Object.hasOwn(discovery, "DshPublicError"), false);
  for (const name of ["endpoint", "onlyKeys", "privateOwnerRequest"]) {
    assert.equal(Object.hasOwn(sdk, name), false, name);
  }
});


test("Public DSH native HTTP applies one 64 KiB success byte limit to declared and chunked replies", async t => {
  const { createServer } = await import("node:http");
  const expected = { ...store, name: "\u{1f600}".repeat(120) };
  const jsonText = JSON.stringify(expected);
  const exact = jsonText + " ".repeat(65536 - Buffer.byteLength(jsonText));
  let raw = exact;
  let declared = true;
  const server = createServer((_req, res) => {
    const headers = { "Content-Type": "application/json", "Cache-Control": "no-store" };
    if (declared) headers["Content-Length"] = Buffer.byteLength(raw);
    res.writeHead(200, headers);
    res.write(raw.slice(0, 512));
    res.end(raw.slice(512));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = "http://127.0.0.1:" + server.address().port;
  for (const framing of [true, false]) {
    declared = framing;
    raw = exact;
    assert.deepEqual(await getPublicStore(url, store.id), expected);
    raw = exact + " ";
    await rejectsAs(() => getPublicStore(url, store.id), 502, "OWNER_RESPONSE_INVALID");
  }
});

test("Public DSH refuses rounded wire revisions, counts, price and quantity", async () => {
  const good = JSON.stringify({ items: [offer], revision: 2 });
  for (const raw of [
    good.replace('"revision":2', '"revision":2.00000000000000001'),
    good.replace('"priceYer":1200', '"priceYer":1200.00000000000000001'),
    good.replace('"revision":2', '"revision":1,"revision":2'),
  ]) await withFetch(async () => new Response(raw, { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } }),
    () => rejectsAs(() => listPublicOffers(base, store.id), 502, "OWNER_RESPONSE_INVALID"));
  await withFetch(async () => new Response('{"items":[{"id":"grocery","storeCount":2.00000000000000001}],"revision":1}', { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } }),
    () => rejectsAs(() => listPublicVerticals(base, "sanaa"), 502, "OWNER_RESPONSE_INVALID"));
  const estimate = JSON.stringify({ storeId: store.id, offerId: offer.id, variantId: offer.variantId, quantity: 2, unitYer: "1200", subtotalYer: "2400" });
  await withFetch(async () => new Response(estimate.replace('"quantity":2', '"quantity":2.00000000000000001'), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } }),
    () => rejectsAs(() => estimatePublicOffer(base, store.id, offer.id, 2), 502, "OWNER_RESPONSE_INVALID"));
});

test("public HTTP failure admission preserves withdrawal and rejects contradictory recovery signals", async t => {
  const { createServer } = await import("node:http");
  let status = 404;
  let body = '{"error":"OWNER_UNAVAILABLE"}';
  let media = "application/json";
  let unfinished = false;
  const server = createServer((_req, res) => {
    res.writeHead(status, { "Content-Type": media, "Cache-Control": "no-store" });
    if (unfinished) {
      res.write(body);
    } else {
      res.end(body);
    }
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const origin = "http://127.0.0.1:" + server.address().port;
  const reads = [
    ["STALE_CURSOR", signal => listPublicCities(origin, { signal })],
    ["STALE_CURSOR", signal => listPublicVerticals(origin, "sanaa", { signal })],
    ["STALE_CURSOR", signal => listPublicStores(origin, "sanaa", { signal })],
    [null, signal => getPublicStore(origin, store.id, signal)],
    ["STALE_CURSOR", signal => listPublicOffers(origin, store.id, { signal })],
    [null, signal => getPublicOffer(origin, store.id, offer.id, signal)],
    ["INSUFFICIENT_AVAILABLE_QUANTITY", signal => estimatePublicOffer(origin, store.id, offer.id, 2, signal)],
  ];
  for (const [conflict, read] of reads) {
    status = 404;
    for (const raw of ['{"error":"NOT_FOUND"}', '{"error":"OWNER_UNAVAILABLE"}', "not-json"]) {
      body = raw;
      await rejectsAs(read, 404, "NOT_FOUND");
    }
    status = 503;
    body = '{"error":"OWNER_UNAVAILABLE"}';
    await rejectsAs(read, 503, "OWNER_UNAVAILABLE");
    for (const raw of ['{"error":"NOT_FOUND"}', '{"error":"OWNER_UNAVAILABLE","extra":true}', '{"error":"OWNER_UNAVAILABLE","error":"OWNER_UNAVAILABLE"}', "not-json"]) {
      body = raw;
      await rejectsAs(read, 503, "OWNER_READ_FAILED");
    }
    body = '{"error":"OWNER_UNAVAILABLE"}';
    for (const invalid of ["text/plain", "application/json; charset=latin1", "application/json; charset=utf-8; charset=utf-8"]) {
      media = invalid;
      await rejectsAs(read, 503, "OWNER_READ_FAILED");
    }
    media = "application/json";
    status = 400;
    body = '{"error":"INVALID_REQUEST"}';
    await rejectsAs(read, 400, "INVALID_REQUEST");
    body = '{"error":"OWNER_UNAVAILABLE"}';
    await rejectsAs(read, 400, "OWNER_READ_FAILED");
    status = 409;
    for (const code of ["STALE_CURSOR", "INSUFFICIENT_AVAILABLE_QUANTITY"]) {
      body = JSON.stringify({ error: code });
      await rejectsAs(read, 409, code === conflict ? code : "OWNER_READ_FAILED");
    }
    // The real socket sends headers and a partial JSON document, but never
    // finishes it. No body-dependent classification is needed in these cases.
    unfinished = true;
    body = '{"error":';
    for (const [headerStatus, expected] of [[404, "NOT_FOUND"], [500, "OWNER_READ_FAILED"], ...(conflict === null ? [[409, "OWNER_READ_FAILED"]] : [])]) {
      status = headerStatus;
      await rejectsAs(() => read(AbortSignal.timeout(1500)), headerStatus, expected);
    }
    unfinished = false;
    status = 503;
    body = '{"error":"OWNER_UNAVAILABLE"}';
    await rejectsAs(read, 503, "OWNER_UNAVAILABLE");
  }
});

test("public pages validate against the original dispatched scope even if caller options change", async () => {
  const cases = [
    [options => listPublicCities(base, options), ["sanaa", "aden"]],
    [options => listPublicVerticals(base, "sanaa", options), [{ id: "grocery", storeCount: 1 }, { id: "bakery", storeCount: 1 }]],
    [options => listPublicStores(base, "sanaa", options), [store, { ...store, id: "store-b" }]],
    [options => listPublicOffers(base, store.id, options), [offer, { ...offer, id: "offer-b" }]],
  ];
  for (const [read, items] of cases) {
    const options = { limit: 1, cursor: "original" };
    await withFetch(async url => {
      assert.equal(new URL(url).searchParams.get("limit"), "1");
      options.limit = 50;
      return json({ items, revision: 1 });
    }, () => rejectsAs(() => read(options), 502, "OWNER_RESPONSE_INVALID"));
    options.limit = 1;
    await withFetch(async url => {
      assert.equal(new URL(url).searchParams.get("cursor"), "original");
      options.cursor = "changed";
      return json({ items: items.slice(0, 1), revision: 1, nextCursor: "original" });
    }, () => rejectsAs(() => read(options), 502, "OWNER_RESPONSE_INVALID"));
  }
  const options = { verticalId: "grocery" };
  await withFetch(async url => {
    assert.equal(new URL(url).searchParams.get("vertical_id"), "grocery");
    options.verticalId = "bakery";
    return json({ items: [{ ...store, verticalId: "bakery" }], revision: 1 });
  }, () => rejectsAs(() => listPublicStores(base, "sanaa", options), 502, "OWNER_RESPONSE_INVALID"));
});

test("public text rejects impossible durable names and preserves exact valid Unicode", async () => {
  for (const [maximum, item, read, envelope] of [
    [120, store, () => getPublicStore(base, store.id), value => value],
    [120, store, () => listPublicStores(base, "sanaa"), value => ({ items: [value], revision: 1 })],
    [160, offer, () => listPublicOffers(base, store.id), value => ({ items: [value], revision: 1 })],
  ]) {
    for (const name of [null, 42, "", "   ", "a\u0000b", "\ud800", "\udfff", "a".repeat(maximum + 1), "😀".repeat(maximum + 1)]) {
      await withFetch(async () => json(envelope({ ...item, name })),
        () => rejectsAs(read, 502, "OWNER_RESPONSE_INVALID"));
    }
    for (const name of ["متجر بثواني", "  دقيق  ", "\ufffd", "\ufeff", "😀".repeat(maximum)]) {
      const expected = envelope({ ...item, name });
      await withFetch(async () => json(expected), async () => assert.deepEqual(await read(), expected));
    }
  }
});

test("public search preserves raw owner text and rejects non-scalar or oversized input before dispatch", async () => {
  let calls = 0;
  let expected = "";
  await withFetch(async url => {
    calls++;
    assert.equal(new URL(url).searchParams.get("q"), expected);
    return json({ items: [], revision: 1 });
  }, async () => {
    for (const read of [
      query => listPublicStores(base, "sanaa", { query }),
      query => listPublicOffers(base, store.id, { query }),
    ]) {
      for (const query of [null, 42, "\u0000", "\ud800", "\udfff", "😀".repeat(81), " ".repeat(81)]) {
        await rejectsAs(() => read(query), 400, "INVALID_SEARCH");
      }
      for (const query of ["", " ", "\u0085مخبز\u0085", "\ufeff", "\ufffd", "😀".repeat(80)]) {
        expected = query;
        await read(query);
      }
    }
  });
  assert.equal(calls, 12);
});

test("public search uses one owner-compatible scalar admission for normalization and wire dispatch", async () => {
  const pattern = new RegExp("^(?:" + publicSearchInputPattern + ")$", "v");
  const astral = String.fromCodePoint(0x1f600);
  const valid = ["", astral.repeat(80), "\tmarket\r", "a\u0001b", "a\u007fb", "\u0085market\u0085", "\ufeffmarket", "\u180e", "\u200b"];
  const invalid = ["\u0000", "\ud800", "\udfff", astral.repeat(81), " ".concat(astral.repeat(80))];
  for (const q of valid) {
    assert.equal(pattern.test(q), true);
    assert.equal(normalizePublicSearch(q), q.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, ""));
    await withFetch(async url => {
      assert.equal(new URL(url).searchParams.get("q"), q);
      return json({ items: [], revision: 1 });
    }, async () => {
      await listPublicStores(base, "sanaa", { query: q });
      await listPublicOffers(base, store.id, { query: q });
    });
  }
  for (const q of invalid) {
    assert.equal(pattern.test(q), false);
    assert.equal(normalizePublicSearch(q), null);
    await withFetch(async () => assert.fail("invalid search reached transport"), async () => {
      await rejectsAs(() => listPublicStores(base, "sanaa", { query: q }), 400, "INVALID_SEARCH");
      await rejectsAs(() => listPublicOffers(base, store.id, { query: q }), 400, "INVALID_SEARCH");
    });
  }
  for (const q of [undefined, null, [], 1]) assert.equal(normalizePublicSearch(q), null);
});

test("all public directory projections reject impossible continuation envelopes", async () => {
  const cases = [
    [options => listPublicCities(base, options), "sanaa", "aden"],
    [options => listPublicVerticals(base, "sanaa", options), { id: "grocery", storeCount: 2 }, { id: "pharmacy", storeCount: 1 }],
    [options => listPublicStores(base, "sanaa", options), store, { ...store, id: "store-b" }],
    [options => listPublicOffers(base, store.id, options), offer, { ...offer, id: "offer-b" }],
  ];
  for (const [read, first, second] of cases) {
    for (const [value, options] of [
      [{ items: [first], revision: 7, nextCursor: "next" }, { limit: 2 }],
      [{ items: [first], revision: 7, nextCursor: "next" }, {}],
      [{ items: [], revision: 7 }, { cursor: "previous" }],
      [{ items: [first, second], revision: 0, nextCursor: "next" }, { limit: 2 }],
      [{ items: [first], revision: 0 }, { cursor: "previous" }],
    ]) {
      await withFetch(async () => json(value), () => rejectsAs(() => read(options), 502, "OWNER_RESPONSE_INVALID"));
    }
    for (const [value, options] of [
      [{ items: [], revision: 0 }, {}],
      [{ items: [first], revision: 7 }, { limit: 2 }],
      [{ items: [first, second], revision: 7, nextCursor: "next" }, { limit: 2 }],
      [{ items: [second], revision: 7 }, { cursor: "previous", limit: 2 }],
    ]) {
      await withFetch(async () => json(value), async () => assert.deepEqual(await read(options), value));
    }
  }
});

test("Offer links and exact owner reads admit only current scoped public facts", async () => {
  const origin = "https://customer.example";
  assert.equal(publicStorefrontOfferUrl(store.id, offer.id, origin), origin + "/storefront/" + store.id + "?offer=" + offer.id);
  for (const id of ["", "../private", ["of-flour"], "UPPER", null]) {
    assert.equal(publicStorefrontOfferUrl(store.id, id, origin), null);
  }
  assert.equal(publicStorefrontOfferUrl(store.id, offer.id, "https://customer.example/private"), null);
  let body = offer;
  let cache = "no-store";
  let status = 200;
  let calls = 0;
  await withFetch(async (url, init) => {
    calls++;
    assert.equal(url, base + "/v1/public/stores/" + store.id + "/offers/" + offer.id);
    assert.equal(init.method, "GET");
    assert.equal(init.credentials, "omit");
    assert.equal(init.redirect, "error");
    assert.equal(init.cache, "no-store");
    return Response.json(body, { status, headers: { "Cache-Control": cache } });
  }, async () => {
    const read = () => getPublicOffer(base, store.id, offer.id);
    assert.deepEqual(await read(), offer);
    for (const bad of [{ id: "other" }, { storeId: "other" }, { available: false }, { stock: 1 }, { priceYer: 0 }]) {
      body = { ...offer, ...bad };
      await rejectsAs(read, 502, "OWNER_RESPONSE_INVALID");
    }
    body = { ...offer, priceYer: "9223372036854775807" };
    assert.deepEqual(await read(), body);
    cache = "public";
    await rejectsAs(read, 502, "OWNER_RESPONSE_INVALID");
    cache = "no-store";
    status = 404;
    body = { error: "NOT_FOUND" };
    await rejectsAs(read, 404, "NOT_FOUND");
    const before = calls;
    await rejectsAs(() => getPublicOffer(base, store.id, "../private"), 400, "INVALID_REQUEST");
    const abort = new AbortController();
    abort.abort();
    await rejectsAs(() => getPublicOffer(base, store.id, offer.id, abort.signal), 0, "OWNER_RESPONSE_STALE");
    assert.equal(calls, before);
  });
});


test("marketplace search binds owner results to city and optional vertical", async () => {
  const { listMarketplaceOffers } = await import("./index.ts");
  const hit = { offer, storeName: store.name, cityId: store.cityId, verticalId: store.verticalId };
  const payload = { items: [hit], revision: 1 };
  await withFetch(async input => {
    const url = new URL(input);
    assert.equal(url.pathname, "/v1/public/offers");
    assert.equal(url.searchParams.get("city_id"), "sanaa");
    assert.equal(url.searchParams.get("vertical_id"), "grocery");
    assert.equal(url.searchParams.get("q"), "flour");
    return new Response(JSON.stringify(payload), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
  }, async () => assert.deepEqual(await listMarketplaceOffers(base, "sanaa", { query: "flour", verticalId: "grocery" }), payload));
  for (const item of [{ ...hit, cityId: "aden" }, { ...hit, verticalId: "pharmacy" },
    { ...hit, privateActor: "x" }, { ...hit, offer: { ...offer, available: false } }]) {
    await withFetch(async () => new Response(JSON.stringify({ items: [item], revision: 1 }), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } }), () =>
      rejectsAs(() => listMarketplaceOffers(base, "sanaa", { verticalId: "grocery" }), 502, "OWNER_RESPONSE_INVALID"));
  }
  await withFetch(async () => { throw new Error("unexpected request"); }, () =>
    rejectsAs(() => listMarketplaceOffers(base, "sanaa", { verticalId: "UPPER" }), 400, "INVALID_VERTICAL"));
});

test("all public owner reads require the current no-store response contract", async t => {
  const { createServer } = await import("node:http");
  const { listMarketplaceOffers } = await import("./index.ts");
  let cache, payload, status = 200;
  const server = createServer((_req, res) => {
    res.writeHead(status, { "Content-Type": "application/json", ...(cache === undefined ? {} : { "Cache-Control": cache }) });
    res.end(JSON.stringify(payload));
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const origin = "http://127.0.0.1:" + server.address().port;
  const page = item => ({ items: [item], revision: 1 });
  const reads = [
    [() => listPublicCities(origin), page("sanaa")],
    [() => listPublicVerticals(origin, "sanaa"), page({ id: "grocery", storeCount: 1 })],
    [() => listPublicStores(origin, "sanaa"), page(store)],
    [() => getPublicStore(origin, store.id), store],
    [() => getPublicStore(origin, store.id, undefined, { includeProfile: true }), { ...store, description: "Published description" }],
    [() => listPublicOffers(origin, store.id), page(offer)],
    [() => listMarketplaceOffers(origin, "sanaa"), page({ offer, storeName: store.name, cityId: store.cityId, verticalId: store.verticalId })],
    [() => getPublicOffer(origin, store.id, offer.id), offer],
    [() => estimatePublicOffer(origin, store.id, offer.id, 2), { storeId: store.id, offerId: offer.id, variantId: offer.variantId, quantity: 2, unitYer: "1200", subtotalYer: "2400" }],
  ];
  for (const [index, [read, value]] of reads.entries()) {
    await t.test(String(index), async () => {
      status = 200;
      payload = value;
      for (const policy of [undefined, "public, max-age=60", "no-cache", "no-store, public"]) {
        cache = policy;
        await rejectsAs(read, 502, "OWNER_RESPONSE_INVALID");
      }
      cache = "no-store";
      assert.deepEqual(await read(), value);
      status = 503;
      payload = { error: "OWNER_UNAVAILABLE" };
      cache = "public, max-age=60";
      await rejectsAs(read, 503, "OWNER_READ_FAILED");
      cache = "no-store";
      await rejectsAs(read, 503, "OWNER_UNAVAILABLE");
      status = 404;
      cache = undefined;
      payload = { error: "OWNER_UNAVAILABLE" };
      await rejectsAs(read, 404, "NOT_FOUND");
    });
  }
});

test("DSH operation identity has the exact owner ASCII and length domain", async () => {
  const { isDshOperationId } = await import("./index.ts");
  for (const id of ["A0._-xyz", "12345678", "x".repeat(128)]) assert.equal(isDshOperationId(id), true);
  for (const id of [null, 12345678, "", "1234567", "x".repeat(129), "operation\n", "operation\r", "operation/", "operation\\", "operation\u0000", "operationش", "operation\uD800"]) assert.equal(isDshOperationId(id), false, JSON.stringify(id));
  for (let code = 0; code < 256; code++) {
    const ch = String.fromCharCode(code);
    const wanted = (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || ".-_".includes(ch);
    assert.equal(isDshOperationId("operatio" + ch), wanted, "character " + code);
  }
});

const sequenceKey = item => item.id;
const sequenceItem = id => Object.freeze({id});
const sequencePage = (ids, revision = 3, nextCursor) => Object.freeze({
  items: Object.freeze(ids.map(sequenceItem)),
  revision,
  ...(nextCursor === undefined ? {} : { nextCursor }),
});
test("first page and same-revision continuations preserve owner order without mutating inputs", () => {
  const first = sequencePage(["a", "b"], 3, "next");
  const initial = Object.freeze([]);
  const current = mergePublicPage(initial, undefined, undefined, first, sequenceKey);
  assert.deepEqual(current, first.items);
  assert.notEqual(current, first.items);
  assert.deepEqual(initial, []);
  assert.ok(Object.isFrozen(current));
  assert.equal(Reflect.set(current, "0", sequenceItem("foreign")), false);
  const second = sequencePage(["c", "d"], 3, "last");
  const merged = mergePublicPage(current, 3, "next", second, sequenceKey);
  assert.deepEqual(merged, [...first.items, ...second.items]);
  assert.ok(Object.isFrozen(merged));
  assert.equal(Reflect.deleteProperty(merged, "0"), false);
  assert.deepEqual(current, first.items);
  assert.deepEqual(mergePublicPage(merged, 3, "last", sequencePage([]), sequenceKey), merged);
});

test("a changed or missing revision and a repeated cursor reject the entire continuation", () => {
  const current = Object.freeze([sequenceItem("a")]);
  for (const [revision, continuation] of [
    [3, sequencePage(["b"], 4, "last")],
    [undefined, sequencePage(["b"], 3, "last")],
    [3, sequencePage(["b"], 3, "next")],
  ]) {
    assert.equal(mergePublicPage(current, revision, "next", continuation, sequenceKey), null);
    assert.deepEqual(current, [sequenceItem("a")]);
  }
});

test("duplicate identifiers within a page or across pages never publish a partial merge", () => {
  assert.equal(mergePublicPage([], undefined, undefined, sequencePage(["a", "a"]), sequenceKey), null);
  const current = Object.freeze([sequenceItem("a"), sequenceItem("b")]);
  for (const ids of [["c", "a"], ["c", "c"], ["b"]]) {
    assert.equal(mergePublicPage(current, 3, "next", sequencePage(ids), sequenceKey), null);
    assert.deepEqual(current, [sequenceItem("a"), sequenceItem("b")]);
  }
  // The same shared rule also admits a valid directory of scalar city IDs.
  assert.deepEqual(mergePublicPage(["sanaa"], 3, "next", {
    items: ["aden"], revision: 3,
  }, id => id), ["sanaa", "aden"]);
});

test("public continuation never admits a missing revision or a consumed cursor", () => {
  assert.equal(mergePublicPage([],undefined,undefined,{items:["sanaa"],nextCursor:"a"},id=>id),null);
  assert.equal(mergePublicPage(["sanaa"],undefined,"a",{items:["aden"]},id=>id),null);
  assert.equal(mergePublicPage(["sanaa"],3,"a",{items:["aden"],revision:3,nextCursor:"previous"},id=>id,new Set(["previous"])),null);
});

test("admitted public projections cannot change price, scope, revision or membership", async t => {
  const { listMarketplaceOffers } = await import("./index.ts");
  const page = item => ({ items: [item], revision: 7, nextCursor: "opaque-next" });
  const estimate = { storeId: store.id, offerId: offer.id, variantId: offer.variantId, quantity: 2, unitYer: "1200", subtotalYer: "2400" };
  const cases = [
    ["cities", page("sanaa"), () => listPublicCities(base, { limit: 1 })],
    ["verticals", page({ id: "grocery", storeCount: 1 }), () => listPublicVerticals(base, "sanaa", { limit: 1 })],
    ["stores", page(store), () => listPublicStores(base, "sanaa", { limit: 1 })],
    ["offers", page(offer), () => listPublicOffers(base, store.id, { limit: 1 })],
    ["marketplace", page({ offer, storeName: store.name, cityId: store.cityId, verticalId: store.verticalId }), () => listMarketplaceOffers(base, "sanaa", { limit: 1 })],
    ["store", store, () => getPublicStore(base, store.id)],
    ["profile", { ...store, description: "Public profile" }, () => getPublicStore(base, store.id, undefined, { includeProfile: true })],
    ["offer", offer, () => getPublicOffer(base, store.id, offer.id)],
    ["estimate", estimate, () => estimatePublicOffer(base, store.id, offer.id, 2)],
    ["empty", { items: [], revision: 0 }, () => listPublicCities(base)],
  ];
  function inspect(node, path) {
    if (node === null || typeof node !== "object") return;
    assert.equal(Object.isFrozen(node), true, path);
    for (const key of Object.keys(node)) {
      assert.equal(Reflect.set(node, key, null), false, path + "." + key);
      assert.equal(Reflect.deleteProperty(node, key), false, path + "." + key);
      inspect(node[key], path + "." + key);
    }
    assert.equal(Reflect.set(node, "unexpected", true), false, path);
  }
  for (const [name, payload, request] of cases) await t.test(name, async () => {
    await withFetch(async () => json(payload), async () => {
      const value = await request();
      assert.deepEqual(value, payload);
      inspect(value, name);
      assert.deepEqual(value, payload);
    });
  });
  await t.test("revision cannot be rewritten to admit mixed owner snapshots", async () => {
    const first = await withFetch(async () => json(page(store)), () => listPublicStores(base, "sanaa", { limit: 1 }));
    const next = await withFetch(async () => json({ items: [{ ...store, id: "store-b" }], revision: 8 }),
      () => listPublicStores(base, "sanaa", { limit: 1, cursor: first.nextCursor }));
    assert.equal(mergePublicPage(first.items, first.revision, first.nextCursor, next, row => row.id), null);
    assert.equal(Reflect.set(next, "revision", first.revision), false);
    assert.equal(mergePublicPage(first.items, first.revision, first.nextCursor, next, row => row.id), null);
  });
});
