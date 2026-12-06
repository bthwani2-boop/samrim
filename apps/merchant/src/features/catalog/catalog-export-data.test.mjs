import assert from "node:assert/strict";
import { test } from "node:test";
import { collectCatalogExport } from "./catalog-export-data.ts";
import { readVerifiedCatalogPage } from "./catalog-pages.ts";

const offer = (id, name = "قهوة يمنية") => ({
  id, storeId: "store-a", productId: "product-"+id, name, variantId: "variant-"+id,
  priceYer: "9223372036854775807", stockUnits: 2, draftVersion: 3, draftEditable: true,
  productActive: false, variantSellable: false, requiredAttributesValid: false,
  published: false, available: false,
});
const page = (items, nextCursor) => ({ actorId: "merchant-a", storeId: "store-a", items,
  ...(nextCursor ? { nextCursor } : {}) });
const run = (read, signal = new AbortController().signal) =>
  collectCatalogExport("merchant-a", "store-a", signal, read);

test("interactive and complete traversal share exact continuation admission", async () => {
  const signal = new AbortController().signal;
  const read = async () => page([]);
  assert.deepEqual(await readVerifiedCatalogPage("merchant-a", "store-a", signal, read, { limit: 20 }), page([]));
  for (const response of [page([]), page([offer("of-a")]), page([offer("of-b"), offer("of-b")]),
    { ...page([offer("of-b")]), storeId: "foreign" }]) {
    await assert.rejects(readVerifiedCatalogPage("merchant-a", "store-a", signal, async () => response,
      { limit: 20, cursor: "of-a" }), /CATALOG_EXPORT_SCOPE/);
  }
  const controller = new AbortController();
  await assert.rejects(readVerifiedCatalogPage("merchant-a", "store-a", controller.signal, async () => {
    controller.abort();
    return page([offer("of-b")]);
  }, { limit: 20, cursor: "of-a" }));
});

test("export reads fresh owner pages and preserves exact YER and draft status", async () => {
  const calls = [];
  const result = await run(async (storeId, actorId, signal, options) => {
    assert.equal(storeId, "store-a");
    assert.equal(actorId, "merchant-a");
    assert.equal(signal.aborted, false);
    calls.push(options);
    return options.cursor ? page([offer("of-b", 'شاي, "عدني"')]) :
      page(Array.from({length: 50}, (_, i) => offer("of-a"+String(i).padStart(2,"0"))), "of-a49");
  });
  assert.deepEqual(calls, [{limit:50}, {limit:50,cursor:"of-a49"}]);
  assert.equal(result.count, 51);
  assert.match(result.csv, /^\uFEFF/);
  assert.match(result.csv, /9223372036854775807/);
  assert.match(result.csv, /"شاي, ""عدني"""/);
  assert.match(result.csv, /"false","false"/);
  assert.doesNotMatch(result.csv, /merchant-a/);
});

test("filtered export sends the same owner selectors on every page, never just loaded rows", async () => {
  const calls = [];
  const items = Array.from({ length: 50 }, (_, i) => ({ ...offer("of-a" + String(i).padStart(2, "0")), published: true, stockUnits: 0, draftEditable: false }));
  const last = { ...offer("of-b"), published: true, stockUnits: 0, draftEditable: false };
  const result = await collectCatalogExport("merchant-a", "store-a", new AbortController().signal,
    async (_store, _actor, _signal, options) => {
      calls.push(options);
      return options.cursor ? page([last]) : page(items, "of-a49");
    }, { query: "قهوة", status: "stockout" });
  assert.deepEqual(calls, [
    { limit: 50, query: "قهوة", status: "stockout" },
    { limit: 50, cursor: "of-a49", query: "قهوة", status: "stockout" },
  ]);
  assert.equal(result.count, 51);
  assert.match(result.csv, /of-b/);
});

test("formula-like names and identifiers are escaped as spreadsheet text", async () => {
  const result = await run(async () => page([
    {...offer("of-a", "  =1+2"), productId: "@SUM(1)"},
    offer("of-b", "\t-2+3"), offer("of-c", "＋1"),
  ]));
  assert.match(result.csv, /"' {2}=1\+2"/);
  assert.match(result.csv, /"'@SUM\(1\)"/);
  assert.match(result.csv, /"'\t-2\+3"/);
  assert.match(result.csv, /"'＋1"/);
});

test("foreign scope, reversed or repeated page, denial and abort never return partial export", async () => {
  const first = page(Array.from({length:50}, (_, i) => offer("of-a"+String(i).padStart(2,"0"))), "of-a49");
  for (const next of [
    {...page([offer("of-b")]), actorId:"merchant-b"},
    {...page([offer("of-b")]), storeId:"store-b"},
    page([{...offer("of-b"), storeId:"store-b"}]),
    page([offer("of-a49")]),
    page([offer("of-c"),offer("of-b")]),
  ]) {
    await assert.rejects(run(async (_s,_a,_signal,opts) => opts.cursor ? next : first));
  }
  await assert.rejects(run(async (_s,_a,_signal,opts) => {
    if(opts.cursor) throw new Error("403");
    return first;
  }), /403/);
  const controller = new AbortController();
  await assert.rejects(run(async () => { controller.abort(); return first; }, controller.signal));
});

test("zero records produces headers only; more than 5000 is rejected without partial file", async () => {
  assert.equal((await run(async () => page([]))).count, 0);
  let calls = 0;
  await assert.rejects(run(async () => {
    const items = Array.from({length:50}, (_, i) => offer("of-"+String(calls*50+i).padStart(5,"0")));
    calls++;
    return page(items, items.at(-1).id);
  }), /CATALOG_EXPORT_LIMIT/);
  assert.equal(calls, 100);
});

test("draft-edit CSV round trips exact values and excludes ambiguous or unsafe offers", async () => {
  const { previewCatalogCsv, reviewCatalogImportRows, buildImportManifest } = await import("./catalog-import-data.ts");
  const items = [
    { ...offer("of-a", 'coffee, "Yemen"'), stockUnits: 0 },
    offer("of-b", "Café"), { ...offer("of-c", "Cafe\u0301"), published: true, draftEditable: false },
    offer("of-d", " =1+2"), offer("of-e", "＋1"), offer("of-f", "قهوة\uFFFD\uFEFF"),
    { ...offer("of-g", "active"), productActive: true, draftEditable: false },
    { ...offer("of-h", "invalid amount"), priceYer: "0" },
    { ...offer("of-i", "stale"), draftVersion: Number.MAX_SAFE_INTEGER, draftEditable: false },
    offer("of-j", " leading "), offer("of-k", "tea"),
  ];
  const calls = [];
  const signal = new AbortController().signal;
  const read = async (_s,_a,_signal,opts) => { calls.push(opts); return page(items); };
  const result = await collectCatalogExport("merchant-a","store-a",signal,read,{query:"ignored"},"draft-edit");
  assert.deepEqual(calls,[{limit:50}],"template must examine complete Store");
  assert.equal(result.count,3);
  assert.equal(result.excluded,8);
  const parsed = previewCatalogCsv(result.csv);
  assert.deepEqual(parsed.map(r=>[r.name,r.priceYer,r.stockUnits]),[
    ['coffee, "Yemen"',"9223372036854775807","0"],["قهوة\uFFFD\uFEFF","9223372036854775807","2"],["tea","9223372036854775807","2"],
  ]);
  const reviewed = await reviewCatalogImportRows(parsed,"merchant-a","store-a",signal,read);
  assert.deepEqual(reviewed.map(r=>r.editableDraft?.id),["of-a","of-f","of-k"]);
  const manifest=buildImportManifest(reviewed,"a".repeat(64),new Set(reviewed.map(r=>r.row)));
  assert.deepEqual(manifest.rows.map(r=>[r.offerId,r.expectedVersion]),[["of-a",3],["of-f",3],["of-k",3]]);
  await assert.rejects(collectCatalogExport("merchant-a","store-a",signal,async()=>page(items.slice(1,10).filter(item=>item.id!=="of-f")),{},"draft-edit"),/CATALOG_IMPORT_TEMPLATE_EMPTY/);
  await assert.rejects(collectCatalogExport("merchant-a","store-a",signal,async()=>{throw Error("403");},{},"draft-edit"),/403/);
});

test("edit export excludes inactive offers that the owner has not admitted for editing", async () => {
  const result = await collectCatalogExport("merchant-a", "store-a", new AbortController().signal,
    async () => page([{ ...offer("of-a", "legacy"), draftEditable: false }, offer("of-b", "original")]), {}, "draft-edit");
  assert.equal(result.count, 1);
  assert.equal(result.excluded, 1);
  assert.doesNotMatch(result.csv, /legacy/);
  assert.match(result.csv, /original/);
});

test("export refuses a vanished advertised page but still accepts a true empty catalog and the exact maximum", async () => {
  const first = Array.from({ length: 50 }, (_, i) => offer("of-" + String(i).padStart(5, "0")));
  await assert.rejects(run(async (_s, _a, _signal, options) =>
    options.cursor ? page([]) : page(first, first.at(-1).id)), /CATALOG_EXPORT_SCOPE/);
  assert.equal((await run(async () => page([]))).count, 0);
  let calls = 0;
  const result = await run(async () => {
    const items = Array.from({ length: 50 }, (_, i) => offer("of-" + String(calls * 50 + i).padStart(5, "0")));
    calls++;
    return page(items, calls < 100 ? items.at(-1).id : undefined);
  });
  assert.equal(calls, 100);
  assert.equal(result.count, 5000);
});

test("catalog read cannot accept a page or start the next one after the elapsed deadline", async (t) => {
  const { runCatalogRead } = await import("./catalog-pages.ts");
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const controller = new AbortController();
  let reads = 0;
  const items = Array.from({ length: 50 }, (_, i) => offer("of-a" + String(i).padStart(2, "0")));
  await assert.rejects(runCatalogRead(controller, async () => {
    reads++;
    now = 120000;
    return page(items, items.at(-1).id);
  }, ({ read }) => run(read, controller.signal)), /CATALOG_READ_TIMEOUT/);
  assert.equal(reads, 1);
  assert.equal(controller.signal.aborted, true);
});

test("catalog read gives up stalled owner calls and lets caller cancellation win", async (t) => {
  const { runCatalogRead } = await import("./catalog-pages.ts");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stalled = () => new Promise(() => {});
  for (const kind of ["timeout", "cancel"]) {
    const controller = new AbortController();
    const waiting = runCatalogRead(controller, stalled, ({ read }) => run(read, controller.signal));
    if (kind === "timeout") t.mock.timers.tick(120000);
    else controller.abort(new Error("cancelled by caller"));
    await assert.rejects(waiting, kind === "timeout" ? /CATALOG_READ_TIMEOUT/ : /cancelled by caller/);
  }
});

test("read deadline is retired after success, before the user may share the file", async (t) => {
  const { runCatalogRead } = await import("./catalog-pages.ts");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const controller = new AbortController();
  const result = await runCatalogRead(controller, async () => page([offer("of-a")]),
    ({ read }) => run(read, controller.signal));
  assert.equal(result.count, 1);
  t.mock.timers.tick(120000);
  assert.equal(controller.signal.aborted, false);
});

test("private report preserves shared versus store-scoped identity without changing draft-edit CSV", async () => {
  const shared = { ...offer("of-a", "Shared"), productScope: "SHARED", draftEditable: false };
  const local = offer("of-b", "Local");
  const explicitLocal = { ...offer("of-c", "Explicit local"), productScope: "STORE_SCOPED" };
  const result = await run(async () => page([shared, local, explicitLocal]));
  const [header, ...rows] = result.csv.replace(/^\uFEFF/u, "").trimEnd().split("\r\n");
  const columns = header.split(",");
  assert.equal(columns.at(-1), "product_scope");
  assert.deepEqual(rows.map(row => row.slice(row.lastIndexOf(",") + 1)), ['"SHARED"', '"STORE_SCOPED"', '"STORE_SCOPED"']);
  const draft = await collectCatalogExport("merchant-a", "store-a", new AbortController().signal,
    async () => page([shared, local, explicitLocal]), {}, "draft-edit");
  assert.equal(draft.csv.split("\r\n")[0], "\uFEFFname,price_yer,stock_units");
  assert.equal(draft.count, 2);
  assert.equal(draft.excluded, 1);
});

test("catalog presentation follows parent workspace admission instead of a second platform event owner", async () => {
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(new URL("./merchant-private-catalog.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(source, /AppState\.addEventListener|window\.addEventListener\("focus"/);
  assert.match(source, /<CatalogVisitBoundary[^>]*access=\{access\}/);
});

test("export rejects owner pages contradicting the requested availability status", async () => {
  await assert.rejects(collectCatalogExport("merchant-a", "store-a", new AbortController().signal,
    async () => page([offer("of-a")]), { status: "published" }), /CATALOG_EXPORT_SCOPE/);
});

test("export snapshots admitted rows before another page is requested", async () => {
  const first = Array.from({length:50}, (_, i) => offer("of-a"+String(i).padStart(2,"0")));
  const result = await run(async (_store, _actor, _signal, options) => {
    if (!options.cursor) return page(first, "of-a49");
    first[0].name = "changed after first owner read";
    first[0].storeId = "foreign-store";
    return page([offer("of-b")]);
  });
  assert.equal(result.count, 51);
  assert.doesNotMatch(result.csv, /changed after first owner read|foreign-store/);
});

test("export rejects an invalid response rather than exporting invented fields", async () => {
  const invalid = {...offer("of-a"), priceYer: "9223372036854775808"};
  await assert.rejects(run(async () => page([invalid])), /CATALOG_EXPORT_SCOPE/);
});
