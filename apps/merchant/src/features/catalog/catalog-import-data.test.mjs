import assert from "node:assert/strict";
import { test } from "node:test";
import { catalogImportByteLimit, previewCatalogCsv, readCatalogCsv, reviewCatalogImportRows } from "./catalog-import-data.ts";

const header = "name,price_yer,stock_units\n";
const catalogOffer = (id, name, extra = {}) => ({
  id, name, storeId: "store-a", productId: "p-"+id, variantId: "v-"+id,
  priceYer: "20", stockUnits: 1, draftVersion: 1, draftEditable: true, published: false, available: false,
  productActive: false, variantSellable: false, requiredAttributesValid: false, ...extra,
});
test("CSV preview preserves exact integer YER, UTF-8 BOM, quoted commas and zero stock", () => {
  const rows = previewCatalogCsv("\uFEFFname,price_yer,stock_units\r\n\"شاي, \"\"عدني\"\"\",9223372036854775807,0\r\nقهوة,1000,2\r\n");
  assert.deepEqual(rows, [
    { row: 2, name: 'شاي, "عدني"', priceYer: "9223372036854775807", stockUnits: "0", reason: "owner-review" },
    { row: 3, name: "قهوة", priceYer: "1000", stockUnits: "2", reason: "owner-review" },
  ]);
});
test("invalid rows and duplicate names remain held without discarding valid rows", () => {
  const rows = previewCatalogCsv(header + "قهوة,500,2\n قهوة ,600,3\nعصير,0,1\nشاي,2.5,1\nماء,50,-1\nزيت,9223372036854775808,1\nسكر,50,2147483648\nخبز,40,1\nناقص,30");
  assert.deepEqual(rows.map(r => r.reason), ["duplicate-name","duplicate-name","invalid","invalid","invalid","invalid","invalid","owner-review","invalid"]);
});
test("record numbering preserves blanks and holds extra fields without dropping valid records", () => {
  const rows = previewCatalogCsv(header + "قهوة,1,0,extra,extra\n\nشاي,2,0");
  assert.deepEqual(rows.map(({ row, reason }) => [row, reason]), [[2,"invalid"], [3,"invalid"], [4,"owner-review"]]);
  assert.throws(() => previewCatalogCsv('"name,price_yer",stock_units\nx,1'), /CSV_HEADER/);
  assert.throws(() => previewCatalogCsv(header + 'x"y,1,0'), /CSV_FORMAT/);
});

test("ambiguous headers, malformed quoting, empty inputs and overflow reject the whole local preview", () => {
  for (const text of ["", "name,name,stock_units\nقهوة,50,1", header, header + '"bad,50,1', header + '"bad"x,50,1', header + "x\u0000,50,1", header + "x,50,1\rnext,50,1"]) {
    assert.throws(() => previewCatalogCsv(text));
  }
  const rows = Array.from({length:5000}, (_, i) => `product-${i},1,0`).join("\n");
  assert.equal(previewCatalogCsv(header+rows).length, 5000);
  assert.throws(() => previewCatalogCsv(header+rows+"\nextra,1,0"), /CSV_LIMIT/);
});

test("bounded file reader preserves UTF-8, rejects inconsistent size and never reads oversized files", async () => {
  const signal = new AbortController().signal;
  const csv = header + "قهوة,1200,5";
  const read = await readCatalogCsv(new Blob([csv]), signal);
  assert.equal(read.source, csv);
  assert.deepEqual(read.bytes,new TextEncoder().encode(csv));
  const bom=new Uint8Array([239,187,191,...read.bytes]);
  const withBom=await readCatalogCsv(new Blob([bom]),signal);
  assert.equal(withBom.source, `\uFEFF${csv}`);
  assert.deepEqual(withBom.bytes,bom);
  await assert.rejects(readCatalogCsv(new Blob([new Uint8Array([0xff])]), signal), /CSV_FORMAT/);
  await assert.rejects(readCatalogCsv({ size: catalogImportByteLimit + 1, stream() { assert.fail("oversized read"); } }, signal), /CSV_LIMIT/);
  for (const [size, data, pattern] of [[1, [1,2], /CSV_LIMIT/], [2,[1],/CSV_FORMAT/]]) {
    await assert.rejects(readCatalogCsv({size, stream: () => new ReadableStream({start(c) {
      c.enqueue(new Uint8Array(data)); c.close();
    }})}, signal), pattern);
  }
});
test("scope abort cancels a pending file stream without preview", async () => {
  const controller = new AbortController();
  let cancelled = false;
  const file = { size: 10, stream: () => new ReadableStream({ cancel() { cancelled = true; } }) };
  const task = readCatalogCsv(file, controller.signal);
  controller.abort();
  await assert.rejects(task, /abort/i);
  assert.equal(cancelled, true);
});

test("owner comparison preserves invalid and local duplicate reasons and does not approve unmatched identities", async () => {
  const rows = previewCatalogCsv(header + " Café ,5,2\nقهوة,10,1\nقهوة,10,2\nماء,0,1\nشاي,50,1");
  const signal = new AbortController().signal;
  const result = await reviewCatalogImportRows(rows, "merchant-a", "store-a", signal, async (store, actor, sig, options) => {
    assert.equal(store, "store-a");
    assert.equal(actor, "merchant-a");
    assert.equal(sig, signal);
    assert.deepEqual(options, {limit:50});
    return {actorId:actor,storeId:store,items:[
      catalogOffer("of-a","CAFE\u0301",{storeId:store}),
      catalogOffer("of-b","قهوة",{storeId:store}),
      catalogOffer("of-c","ماء",{storeId:store}),
    ]};
  });
  assert.deepEqual(result.map(row => row.reason),
    ["existing-store-name","duplicate-name","duplicate-name","invalid","owner-review"]);
  assert.equal(rows[0].reason, "owner-review");
});

test("review preserves non-ASCII name edges and cannot select a different draft by trimming them", async () => {
  const name = "قهوة\uFEFF";
  const signal = new AbortController().signal;
  const csv = await readCatalogCsv(new Blob([`${header}${name},50,1\nشاي\uFFFD,60,1`]), signal);
  const rows = previewCatalogCsv(csv.source);
  assert.deepEqual(rows.map(row => row.name), [name, "شاي\uFFFD"]);
  const offer = catalogOffer("of-a","قهوة",{priceYer:"25",stockUnits:0});
  const reviewed = await reviewCatalogImportRows(rows, "merchant-a", "store-a", signal, async () => ({
    actorId:"merchant-a",storeId:"store-a",items:[offer,{...offer,id:"of-b",name:"شاي\uFFFD"}],
  }));
  assert.equal(reviewed[0].editableDraft, undefined);
  assert.equal(reviewed[1].editableDraft?.id, "of-b");
});

test("owner review rejects incomplete, foreign, repeated and aborted pagination without publishing partial matches", async () => {
  const rows = previewCatalogCsv(header + "قهوة,1,1");
  const page = (items, nextCursor) => ({actorId:"merchant-a",storeId:"store-a",items,...(nextCursor ? {nextCursor} : {})});
  const items = Array.from({length:50},(_,i)=>catalogOffer("of-"+String(i).padStart(2,"0"),"قهوة"));
  const first = page(items,"of-49");
  const run = (read, signal=new AbortController().signal) => reviewCatalogImportRows(rows,"merchant-a","store-a",signal,read);
  for (const next of [
    {...page([]),actorId:"other"},
    {...page([]),storeId:"other"},
    page([catalogOffer("of-49","قهوة")]),
    page([catalogOffer("of-z","قهوة",{storeId:"other"})]),
    page([catalogOffer("of-z","قهوة")],"of-z"),
  ]) await assert.rejects(run(async (_s,_a,_signal,opt)=>opt.cursor ? next : first), /CATALOG_EXPORT_SCOPE/);
  await assert.rejects(run(async (_s,_a,_signal,opt)=>{
    if(opt.cursor) throw new Error("revoked");
    return first;
  }),/revoked/);
  const controller = new AbortController();
  await assert.rejects(run(async ()=>{controller.abort();return first;},controller.signal));
  assert.equal(rows[0].reason,"owner-review");
});

test("conflict detail preserves exact owner price and stock only for a unique matching offer", async () => {
  const rows = previewCatalogCsv(header + "قهوة,100,2\nشاي,200,3\nماء,300,4");
  const offer = (id, name, priceYer, stockUnits, published) => catalogOffer(id,name,{priceYer,stockUnits,published,draftEditable:!published});
  const result = await reviewCatalogImportRows(rows,"merchant-a","store-a",new AbortController().signal,
    async () => ({actorId:"merchant-a",storeId:"store-a",items:[
      offer("of-a","قهوة","9223372036854775807",0,true),
      offer("of-b","شاي","90",10,false),
      offer("of-c","شاي","190",20,true),
    ]}));
  assert.deepEqual(result[0].match,{count:1,priceYer:"9223372036854775807",stockUnits:0,published:true});
  assert.deepEqual(result[1].match,{count:2});
  assert.equal(result[2].match,undefined);
  assert.equal(result[2].reason,"owner-review");
  assert.equal(rows[0].match,undefined);
});

test("only one inactive versioned draft can be selected; duplicate and active identities remain held", async () => {
  const rows = previewCatalogCsv(header + "قهوة,100,2\nشاي,200,3\nماء,300,4\nسكر,400,5\nملح,500,6\nدقيق,600,7");
  const offer = (id,name,change={}) => ({
    id, name, storeId:"store-a", productId:"pr-"+id, variantId:"va-"+id,
    priceYer:"20", stockUnits:1, draftVersion:7, draftEditable:true,
    published:false, available:false, productActive:false, variantSellable:false,
    requiredAttributesValid:false, ...change,
  });
  const selected = offer("of-a","قهوة");
  const result = await reviewCatalogImportRows(rows,"merchant-a","store-a",new AbortController().signal,
    async () => ({actorId:"merchant-a",storeId:"store-a",items:[
      selected, offer("of-b","شاي"), offer("of-c","شاي"),
      offer("of-d","ماء",{published:true,draftEditable:false}), offer("of-e","سكر",{productActive:true,draftEditable:false}),
      offer("of-f","ملح",{draftVersion:Number.MAX_SAFE_INTEGER,draftEditable:false}), offer("of-g","دقيق",{productScope:"SHARED",draftEditable:false}),
    ]}));
  assert.deepEqual(result[0].editableDraft,selected);
  assert.deepEqual(result.slice(1).map(row=>row.editableDraft),[undefined,undefined,undefined,undefined,undefined]);
  assert.equal(result[1].match.count,2);
  assert.equal(rows[0].editableDraft,undefined);
});

test("inactive offers without DSH creation provenance cannot become import edit targets", async () => {
  const rows = previewCatalogCsv(header + "legacy,100,2\noriginal,200,3");
  const result = await reviewCatalogImportRows(rows, "merchant-a", "store-a", new AbortController().signal,
    async () => ({ actorId: "merchant-a", storeId: "store-a", items: [
      catalogOffer("of-a", "legacy", { draftEditable: false }), catalogOffer("of-b", "original"),
    ] }));
  assert.equal(result[0].editableDraft, undefined);
  assert.equal(result[1].editableDraft?.id, "of-b");
});

test("CSV cancellation does not await uncooperative local file cleanup", async () => {
  const controller = new AbortController();
  let cancelled = 0;
  const stream = new ReadableStream({ cancel() { cancelled++; return new Promise(() => {}); } });
  const result = readCatalogCsv({ size: 10, stream: () => stream }, controller.signal);
  controller.abort();
  let timer;
  try {
    await assert.rejects(Promise.race([
      result,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("cleanup stalled")), 100); }),
    ]), /abort/i);
    assert.equal(cancelled, 1);
    assert.equal(stream.locked, false);
  } finally { clearTimeout(timer); }
});

test("CSV overflow rejects without waiting for cancellation and permits the next file", async () => {
  const signal = new AbortController().signal;
  let cancelled = 0;
  const stream = new ReadableStream({
    start(c) { c.enqueue(Uint8Array.of(1, 2)); },
    cancel() { cancelled++; return new Promise(() => {}); },
  });
  let timer;
  try {
    await assert.rejects(Promise.race([
      readCatalogCsv({ size: 1, stream: () => stream }, signal),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("cleanup stalled")), 100); }),
    ]), /CSV_LIMIT/);
    assert.equal(cancelled, 1);
    assert.equal(stream.locked, false);
    assert.equal((await readCatalogCsv(new Blob(["abc"]), signal)).source, "abc");
  } finally { clearTimeout(timer); }
});

test("CSV cleanup rejection preserves the original error and releases the stream", async () => {
  const signal = new AbortController().signal;
  const stream = new ReadableStream({
    start(c) { c.enqueue(Uint8Array.of(1, 2)); },
    cancel() { throw new Error("local cleanup failed"); },
  });
  await assert.rejects(readCatalogCsv({ size: 1, stream: () => stream }, signal), /CSV_LIMIT/);
  assert.equal(stream.locked, false);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(readCatalogCsv({ size: 1, stream() { assert.fail("aborted read"); } }, controller.signal), /abort/i);
  for (const size of [0, -1, 1.5, NaN]) {
    await assert.rejects(readCatalogCsv({ size, stream() { assert.fail("invalid size read"); } }, signal), /CSV_LIMIT/);
  }
});

test("manifest preserves bounded invalid-row diagnostics without granting edit targets", async () => {
  const { buildImportManifest } = await import("./catalog-import-data.ts");
  const draft = { id: "of-a", draftVersion: 7 };
  const longName = "ق".repeat(161);
  const rows = [
    { row: 2, name: "قهوة", priceYer: "0", stockUnits: "-1", reason: "invalid", editableDraft: draft },
    { row: 3, name: longName, priceYer: "1".repeat(20), stockUnits: "1".repeat(11), reason: "invalid" },
    { row: 4, name: "a\u0001b", priceYer: "2\u007f", stockUnits: "3\n", reason: "invalid" },
    { row: 5, name: "😀".repeat(160), priceYer: "1".repeat(19), stockUnits: "1".repeat(10), reason: "invalid" },
    { row: 6, name: "شاي", priceYer: "100", stockUnits: "2", reason: "existing-store-name", editableDraft: draft },
    { row: 7, name: "ماء", priceYer: "100", stockUnits: "2", reason: "existing-store-name", editableDraft: draft },
    { row: 8, name: "سكر", priceYer: "100", stockUnits: "2", reason: "owner-review" },
  ];
  const digest = "a".repeat(64);
  const manifest = buildImportManifest(rows, digest, new Set([2, 3, 4, 5, 6]));
  assert.deepEqual(manifest, {
    sourceSha256: digest,
    rows: [
      { row: 2, name: "قهوة", priceYer: "0", stockUnits: "-1", sourceIssue: "INVALID_ROW" },
      { row: 3, name: "", priceYer: "", stockUnits: "", sourceIssue: "INVALID_ROW" },
      { row: 4, name: "", priceYer: "", stockUnits: "", sourceIssue: "INVALID_ROW" },
      { row: 5, name: "😀".repeat(160), priceYer: "1".repeat(19), stockUnits: "1".repeat(10), sourceIssue: "INVALID_ROW" },
      { row: 6, name: "شاي", priceYer: "100", stockUnits: "2", offerId: "of-a", expectedVersion: 7 },
      { row: 7, name: "ماء", priceYer: "100", stockUnits: "2" },
      { row: 8, name: "سكر", priceYer: "100", stockUnits: "2" },
    ],
  });
  assert.equal(rows[0].editableDraft, draft);
});

test("file decoding and direct CSV admission agree on one optional UTF-8 BOM", async () => {
  const signal = new AbortController().signal;
  const csv = `${header}قهوة,1200,5`;
  for (const count of [0, 1, 2, 3]) {
    const text = "\uFEFF".repeat(count) + csv;
    const bytes = new TextEncoder().encode(text);
    const file = await readCatalogCsv(new Blob([bytes]), signal);
    assert.deepEqual(file.bytes, bytes);
    assert.equal(file.source, text);
    if (count <= 1) {
      assert.deepEqual(previewCatalogCsv(file.source), previewCatalogCsv(text));
    } else {
      assert.throws(() => previewCatalogCsv(text), /CSV_HEADER/);
      assert.throws(() => previewCatalogCsv(file.source), /CSV_HEADER/);
    }
  }
});

test("re-review retains the exact local source and re-resolves all owner observations", async () => {
  const { createCatalogImportSource, buildImportManifest } = await import("./catalog-import-data.ts");
  const source = createCatalogImportSource(header + "قهوة,100,2\nشاي,200,3\nماء,0,1", "a".repeat(64));
  assert.ok(Object.isFrozen(source));
  assert.ok(Object.isFrozen(source.rows));
  assert.ok(source.rows.every(Object.isFrozen));
  const offer = (id, name, draftVersion, extra = {}) => ({
    id, name, storeId:"store-a", productId:"p-"+id, variantId:"v-"+id, priceYer:"20",
    stockUnits:1, draftVersion, draftEditable:true, published:false, available:false, productActive:false,
    variantSellable:false, requiredAttributesValid:false, ...extra,
  });
  const signal = new AbortController().signal;
  const read = items => async () => ({ actorId:"merchant-a", storeId:"store-a", items });
  const first = await reviewCatalogImportRows(source.rows,"merchant-a","store-a",signal,
    read([offer("of-a","قهوة",7)]));
  assert.equal(first[0].editableDraft.draftVersion,7);
  assert.equal(first[1].reason,"owner-review");
  await assert.rejects(reviewCatalogImportRows(source.rows,"merchant-a","store-a",signal,
    async () => { throw new Error("revoked"); }), /revoked/);
  const second = await reviewCatalogImportRows(source.rows,"merchant-a","store-a",signal,
    read([offer("of-a","قهوة",8,{published:true,draftEditable:false}),offer("of-b","شاي",2)]));
  assert.equal(second[0].editableDraft,undefined);
  assert.equal(second[0].match.published,true);
  assert.equal(second[1].editableDraft.draftVersion,2);
  assert.equal(second[2].reason,"invalid");
  assert.equal(first[0].editableDraft.draftVersion,7);
  assert.deepEqual(source.rows.map(row=>row.reason),["owner-review","owner-review","invalid"]);
  const manifest = buildImportManifest(second,source.sourceSha256,new Set([2,3]));
  assert.equal(manifest.sourceSha256,"a".repeat(64));
  assert.equal(manifest.rows[0].offerId,undefined);
  assert.equal(manifest.rows[1].offerId,"of-b");
  assert.equal(manifest.rows[1].expectedVersion,2);
  assert.throws(()=>createCatalogImportSource(header+"قهوة,1,0","invalid"),/CSV_FORMAT/);
});

test("import preview rejects a vanished advertised continuation rather than approving incomplete identity observations", async () => {
  const rows = previewCatalogCsv(header + "قهوة,10,1");
  const items = Array.from({ length: 50 }, (_, i) => catalogOffer("of-" + String(i).padStart(2, "0"), "قهوة"));
  const signal = new AbortController().signal;
  const read = async (_store, _actor, _signal, options) => ({
    actorId: "merchant-a", storeId: "store-a",
    ...(options.cursor ? { items: [] } : { items, nextCursor: "of-49" }),
  });
  await assert.rejects(reviewCatalogImportRows(rows, "merchant-a", "store-a", signal, read), /CATALOG_EXPORT_SCOPE/);
  assert.equal(rows[0].reason, "owner-review");
});

test("CSV preflight stops before a further file read once the catalog deadline has elapsed", async (t) => {
  const { runCatalogRead } = await import("./catalog-read.ts");
  let now = 0;
  let pulls = 0;
  let cancelled = 0;
  t.mock.method(performance, "now", () => now);
  const controller = new AbortController();
  const file = { size: 2, stream: () => new ReadableStream({
    pull(stream) {
      pulls++;
      stream.enqueue(new Uint8Array([65]));
      if (pulls === 1) now = 120000;
      else stream.close();
    },
    cancel() { cancelled++; },
  }, { highWaterMark: 0 }) };
  await assert.rejects(runCatalogRead(controller, async () => assert.fail("unexpected owner read"),
    ({ check }) => readCatalogCsv(file, controller.signal, check)), /CATALOG_READ_TIMEOUT/);
  assert.equal(pulls, 1);
  assert.equal(cancelled, 1);
});

test("owner preview rejects malformed records and does not admit a mutable draft", async () => {
  const rows = previewCatalogCsv(header + "قهوة,100,2");
  const first = Array.from({length:50}, (_,i) => catalogOffer("of-"+String(i).padStart(2,"0"), i===0?"قهوة":"other-"+i));
  const run = read => reviewCatalogImportRows(rows,"merchant-a","store-a",new AbortController().signal,read);
  const result = await run(async (_s,_a,_signal,options) => {
    if (!options.cursor) return {actorId:"merchant-a",storeId:"store-a",items:first,nextCursor:"of-49"};
    first[0].draftVersion = 99;
    first[0].name = "changed";
    return {actorId:"merchant-a",storeId:"store-a",items:[catalogOffer("of-z","other")]};
  });
  assert.equal(result[0].editableDraft?.id,"of-00");
  assert.equal(result[0].editableDraft?.draftVersion,1);
  await assert.rejects(run(async () => ({actorId:"merchant-a",storeId:"store-a",items:[{id:"of-a",storeId:"store-a",name:"قهوة"}]})), /CATALOG_EXPORT_SCOPE/);
});

test("raw CSV identity must fit the import contract before a row can be reviewed", async () => {
  const { buildImportManifest } = await import("./catalog-import-data.ts");
  const { validMerchantCatalogImportChange } = await import("@bthwani/dsh");
  const longName = "Rice" + "\u00a0".repeat(2050);
  const rows = previewCatalogCsv(header + longName + ",1,0\nTea,2,0");
  assert.deepEqual(rows.map(row => row.reason), ["invalid", "owner-review"]);
  const reviewed = await reviewCatalogImportRows(rows, "merchant-a", "store-a",
    new AbortController().signal, async () => ({
      actorId: "merchant-a", storeId: "store-a", items: [catalogOffer("of-tea", "Tea")],
    }));
  const manifest = buildImportManifest(reviewed, "a".repeat(64), new Set([2, 3]));
  assert.equal(manifest.rows[0].sourceIssue, "INVALID_ROW");
  assert.equal(manifest.rows[0].offerId, undefined);
  assert.equal(manifest.rows[1].offerId, "of-tea");
  assert.equal(validMerchantCatalogImportChange(manifest), true);
});

test("raw name boundary uses UTF-8 bytes and retains valid source spelling", async () => {
  const { buildImportManifest } = await import("./catalog-import-data.ts");
  const { validMerchantCatalogImportChange } = await import("@bthwani/dsh");
  const name = "Rice" + "\u00a0".repeat(2046);
  const rows = previewCatalogCsv(header + name + ",1,0\n" + name + "\u00a0,1,0\nTea,2,0");
  assert.deepEqual(rows.map(row => row.reason), ["owner-review", "invalid", "owner-review"]);
  const manifest = buildImportManifest(rows, "a".repeat(64), new Set());
  assert.equal(manifest.rows[0].name, name);
  assert.equal(manifest.rows[1].name, "");
  assert.equal(validMerchantCatalogImportChange(manifest), true);
  const malformed = buildImportManifest([{ row: 2, name: "\ud800", priceYer: "1", stockUnits: "0", reason: "invalid" }], "a".repeat(64), new Set());
  assert.equal(malformed.rows[0].name, "");
  assert.equal(validMerchantCatalogImportChange(malformed), true);
});

test("only an explicitly selected unmatched row can create a Store draft", async () => {
  const { buildImportManifest } = await import("./catalog-import-data.ts");
  const rows = previewCatalogCsv(header + "New item,50,0");
  const reviewed = await reviewCatalogImportRows(rows, "merchant-a", "store-a",
    new AbortController().signal, async () => ({ actorId: "merchant-a", storeId: "store-a", items: [] }));
  assert.deepEqual(buildImportManifest(reviewed, "a".repeat(64), new Set()).rows[0],
    { row: 2, name: "New item", priceYer: "50", stockUnits: "0" });
  assert.deepEqual(buildImportManifest(reviewed, "a".repeat(64), new Set([2])).rows[0],
    { row: 2, name: "New item", priceYer: "50", stockUnits: "0", createDraft: true });

  const observedExisting = await reviewCatalogImportRows(rows, "merchant-a", "store-a",
    new AbortController().signal, async () => ({ actorId: "merchant-a", storeId: "store-a", items: [catalogOffer("of-existing", "New item")] }));
  assert.equal("createDraft" in buildImportManifest(observedExisting, "a".repeat(64), new Set([2])).rows[0], false);
});
