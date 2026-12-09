import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {test} from "node:test";
import {merchantCatalogImport,parseMerchantCatalogImportResult,prepareMerchantCatalogImport,validMerchantCatalogImportChange} from "./catalog-import.ts";

const fixtureBearer = Buffer.alloc(32, 7).toString("base64url");
const actor="merchant-a",store="store-a",run="run-0001",sourceSha256="a".repeat(64);
const change={sourceSha256,rows:[{row:2,name:"Milk",priceYer:"9223372036854775807",stockUnits:"0",offerId:"of-draft",expectedVersion:4},{row:3,name:"Other",priceYer:"",stockUnits:"0"}]};
const initial={actorId:actor,storeId:store,runId:run,sourceSha256,total:2,processed:0,accepted:0,held:0,failed:0,offset:0,outcomes:[]};
const complete={...initial,processed:2,accepted:1,held:1,outcomes:[{row:2,status:"ACCEPTED",reason:"UPDATED",offerId:"of-draft",resultVersion:5},{row:3,status:"HELD",reason:"INVALID_VALUES"}]};
test("cold SDK import and catalog UTF-8 admission need no global TextEncoder", () => {
  const script = `
    import assert from 'node:assert/strict';
    globalThis.TextEncoder = undefined;
    const sdk = await import(${JSON.stringify(new URL("./index.ts", import.meta.url).href)});
    const manifest = ${JSON.stringify(change)};
    const row = manifest.rows[0];
    for (const [name, valid] of [
      ['a'.repeat(4096), true], ['a'.repeat(4097), false],
      [String.fromCodePoint(0x639).repeat(2048), true],
      [String.fromCodePoint(0x639).repeat(2049), false],
      [String.fromCodePoint(0x1f600).repeat(1024), true],
      [String.fromCodePoint(0x1f600).repeat(1025), false],
      [String.fromCharCode(0xd800), false],
      [String.fromCharCode(0), false],
    ]) {
      assert.equal(sdk.validMerchantCatalogImportChange({...manifest, rows:[{...row,name}]}), valid);
    }
  `;
  const result = spawnSync(process.execPath, ["--experimental-transform-types", "--input-type=module", "--eval", script], { encoding: "utf8" });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
});

test("manifest and result validation reject ambiguous or foreign owner facts",()=>{
  assert.ok(validMerchantCatalogImportChange(change));
  assert.ok(validMerchantCatalogImportChange({...change,rows:[change.rows[0],{...change.rows[1],sourceIssue:"INVALID_ROW"}]}));
  assert.equal(validMerchantCatalogImportChange({...change,rows:[{...change.rows[0],sourceIssue:"INVALID_ROW"}]}),false);
  assert.equal(validMerchantCatalogImportChange({...change,rows:[change.rows[0],{...change.rows[1],sourceIssue:"UNKNOWN"}]}),false);
  for(const bad of [{...change,rows:[{...change.rows[0],row:3}]},{...change,rows:[{...change.rows[0],expectedVersion:0}]},{...change,rows:[{...change.rows[0],priceYer:1}]},{...change,rows:[{...change.rows[0],unexpected:true}]}])assert.equal(validMerchantCatalogImportChange(bad),false);
  assert.deepEqual(parseMerchantCatalogImportResult(complete,actor,store,run),complete);
  for(const bad of [{...complete,actorId:"merchant-b"},{...complete,storeId:"store-b"},{...complete,runId:"run-0002"},{...complete,offset:1},{...complete,outcomes:complete.outcomes.slice(0,1)},{...complete,outcomes:[{...complete.outcomes[0],resultVersion:1},complete.outcomes[1]]},{...complete,outcomes:[complete.outcomes[0],{...complete.outcomes[1],offerId:"of-foreign"}]}])assert.throws(()=>parseMerchantCatalogImportResult(bad,actor,store,run),{code:"OWNER_RESPONSE_INVALID"});
});

test("explicit new drafts have a distinct manifest and version-one receipt",()=>{
  const creation={sourceSha256,rows:[{row:2,name:"New item",priceYer:"50",stockUnits:"0",createDraft:true}]};
  assert.equal(validMerchantCatalogImportChange(creation),true);
  for(const bad of [
    {...creation,rows:[{...creation.rows[0],createDraft:false}]},
    {...creation,rows:[{...creation.rows[0],expectedVersion:1}]},
    {...creation,rows:[{...creation.rows[0],offerId:"of-old",expectedVersion:1}]},
    {...creation,rows:[{...creation.rows[0],sourceIssue:"INVALID_ROW"}]},
  ]) assert.equal(validMerchantCatalogImportChange(bad),false);
  const result={...initial,total:1,processed:1,accepted:1,outcomes:[{row:2,status:"ACCEPTED",reason:"CREATED",offerId:"of-new",resultVersion:1}]};
  assert.deepEqual(parseMerchantCatalogImportResult(result,actor,store,run),result);
  assert.throws(()=>parseMerchantCatalogImportResult({...result,outcomes:[{...result.outcomes[0],resultVersion:2}]},actor,store,run),{code:"OWNER_RESPONSE_INVALID"});
  const start=prepareMerchantCatalogImport(actor,store,run,"PUT",creation);
  const updatedInstead={...result,outcomes:[{row:2,status:"ACCEPTED",reason:"UPDATED",offerId:"of-new",resultVersion:2}]};
  assert.throws(()=>start.acceptResult(updatedInstead),{code:"OPERATION_RESULT_UNKNOWN"});
});
test("client binds generated operation and exact manifest, keeps same run on read/advance",async()=>{
  const original=globalThis.fetch,calls=[];
  try{
    globalThis.fetch=async(url,init)=>{calls.push({url:new URL(url),init});const v=init.method==="PUT"?initial:complete;return Response.json(v,{headers:{"Cache-Control":"no-store"}});};
    const signal=new AbortController().signal;
    await merchantCatalogImport("http://127.0.0.1:3202",actor,store,run,fixtureBearer,"PUT",signal,change);
    await merchantCatalogImport("http://127.0.0.1:3202",actor,store,run,fixtureBearer,"PATCH",signal);
    await merchantCatalogImport("http://127.0.0.1:3202",actor,store,run,fixtureBearer,"GET",signal);
    assert.deepEqual(calls.map(c=>c.init.method),["PUT","PATCH","GET"]);
    assert.ok(calls.every(c=>c.url.pathname==="/v1/stores/store-a/catalog-imports/run-0001"&&c.init.headers.Authorization==="Bearer " + fixtureBearer));
    assert.deepEqual(JSON.parse(calls[0].init.body),change);
    assert.equal(calls[1].init.body,undefined);
    assert.equal(calls[2].init.body,undefined);
    await assert.rejects(merchantCatalogImport("http://127.0.0.1:3202",actor,store,run,fixtureBearer,"GET",AbortSignal.abort()),{code:"OWNER_RESPONSE_STALE"});
    assert.equal(calls.length,3);
  }finally{globalThis.fetch=original;}
});


test("import admission rejects sparse manifests and non-string receipt reasons",()=>{
  assert.equal(validMerchantCatalogImportChange({...change,rows:new Array(2)}),false);
  assert.throws(()=>parseMerchantCatalogImportResult({...complete,outcomes:new Array(2)},actor,store,run),{code:"OWNER_RESPONSE_INVALID"});
  assert.throws(()=>parseMerchantCatalogImportResult({...complete,outcomes:[complete.outcomes[0],{...complete.outcomes[1],reason:["INVALID_VALUES"]}]},actor,store,run),{code:"OWNER_RESPONSE_INVALID"});
});
test("import acknowledgement binds the manifest actually sent, not mutable caller state",async t=>{
  const input=structuredClone(change);
  const original=input.sourceSha256;
  t.mock.method(globalThis,"fetch",async(_url,init)=>{
    assert.equal(JSON.parse(init.body).sourceSha256,original);
    input.sourceSha256="b".repeat(64);
    input.rows.push({row:4,name:"Later",priceYer:"1",stockUnits:"0"});
    return Response.json(initial,{headers:{"Cache-Control":"no-store"}});
  });
  assert.deepEqual(await merchantCatalogImport("http://127.0.0.1:3202",actor,store,run,fixtureBearer,"PUT",new AbortController().signal,input),initial);
});
test("an invalid runtime method cannot dispatch an advance",async t=>{
  t.mock.method(globalThis,"fetch",()=>assert.fail("must not dispatch"));
  await assert.rejects(merchantCatalogImport("http://127.0.0.1:3202",actor,store,run,fixtureBearer,"DELETE",new AbortController().signal),{code:"INVALID_REQUEST"});
});


test("replayed manifest receipt cannot report impossible row outcomes or permit mutation of admitted facts", async t => {
  const malformed = {...change.rows[1], sourceIssue: "INVALID_ROW"};
  const manifest = {...change, rows:[change.rows[0], malformed]};
  let reply = {...complete, outcomes:[complete.outcomes[0], {...complete.outcomes[1], reason:"INVALID_VALUES"}]};
  t.mock.method(globalThis,"fetch",async()=>Response.json(reply,{headers:{"Cache-Control":"no-store"}}));
  const invoke=()=>merchantCatalogImport("http://127.0.0.1:3202",actor,store,run,fixtureBearer,"PUT",new AbortController().signal,manifest);
  const admitted = await invoke();
  assert.ok(Object.isFrozen(admitted) && Object.isFrozen(admitted.outcomes) && admitted.outcomes.every(Object.isFrozen));
  for (const outcomes of [
    [{row:2,status:"HELD",reason:"UNSELECTED"}, {row:3,status:"HELD",reason:"INVALID_VALUES"}],
    [complete.outcomes[0], {row:3,status:"HELD",reason:"DUPLICATE"}],
    [complete.outcomes[0], {row:3,status:"FAILED",reason:"OPERATION_CONFLICT"}],
  ]) {
    reply = {...complete, outcomes, accepted:outcomes.filter(o=>o.status==="ACCEPTED").length, held:outcomes.filter(o=>o.status==="HELD").length, failed:outcomes.filter(o=>o.status==="FAILED").length};
    await assert.rejects(invoke(),{code:"OPERATION_RESULT_UNKNOWN"});
  }
});

test("a replayed start receipt must identify the exact selected draft and next version",async t=>{
  let reply=complete;
  t.mock.method(globalThis,"fetch",async()=>Response.json(reply,{headers:{"Cache-Control":"no-store"}}));
  const invoke=()=>merchantCatalogImport("http://127.0.0.1:3202",actor,store,run,fixtureBearer,"PUT",new AbortController().signal,change);
  assert.deepEqual(await invoke(),complete);
  for(const wrong of [
    {...complete,outcomes:[{...complete.outcomes[0],offerId:"of-foreign"},complete.outcomes[1]]},
    {...complete,outcomes:[{...complete.outcomes[0],resultVersion:6},complete.outcomes[1]]},
    {...complete,outcomes:[complete.outcomes[0],{row:3,status:"ACCEPTED",reason:"UPDATED",offerId:"of-new",resultVersion:2}]},
    {...complete,offset:1,outcomes:[complete.outcomes[1]]},
  ]) {
    reply=wrong;
    await assert.rejects(invoke(),{code:"OPERATION_RESULT_UNKNOWN"});
  }
});

test("import outcome pages bind the requested offset to the current durable receipt", async t => {
  const outcomes = Array.from({ length: 26 }, (_, index) => ({
    row: index + 2, status: "HELD", reason: "UNSELECTED",
  }));
  const result = { ...initial, total: 26, processed: 26, held: 26 };
  const offsets = [];
  let forged = false;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(init.method, "GET");
    assert.equal(init.cache, "no-store");
    assert.equal(init.credentials, "omit");
    assert.equal(init.body, undefined);
    const query = new URL(url).searchParams.get("offset");
    offsets.push(query);
    const offset = Math.min(Number(query ?? 0), result.processed);
    const start = forged ? 0 : offset;
    return Response.json({ ...result, offset: start, outcomes: outcomes.slice(start, start + 25) }, {
      headers: { "Cache-Control": "no-store" },
    });
  });
  const read = offset => merchantCatalogImport(
    "http://127.0.0.1:3202", actor, store, run, fixtureBearer, "GET",
    new AbortController().signal, undefined, offset,
  );
  assert.deepEqual(await read(0), { ...result, offset: 0, outcomes: outcomes.slice(0, 25) });
  assert.deepEqual(await read(25), { ...result, offset: 25, outcomes: outcomes.slice(25) });
  assert.deepEqual(await read(5000), { ...result, offset: 26, outcomes: [] });
  forged = true;
  await assert.rejects(read(25), { code: "OWNER_RESPONSE_INVALID" });
  for (const offset of [-1, 0.5, 5001, "25"]) {
    await assert.rejects(read(offset), { code: "INVALID_REQUEST" });
  }
  await assert.rejects(merchantCatalogImport(
    "http://127.0.0.1:3202", actor, store, run, fixtureBearer, "PATCH",
    new AbortController().signal, undefined, 1,
  ), { code: "INVALID_REQUEST" });
  assert.deepEqual(offsets, [null, "25", "5000", "25"]);
});

test("import receipt pages reject invalid progress and noncontiguous row identities", () => {
  const held = { row: 2, status: "HELD", reason: "UNSELECTED" };
  const failed = { row: 3, status: "FAILED", reason: "OPERATION_CONFLICT" };
  const result = { ...complete, accepted: 0, held: 1, failed: 1, outcomes: [held, failed] };
  assert.deepEqual(parseMerchantCatalogImportResult(result, actor, store, run), result);
  for (const invalid of [
    { ...result, processed: 3 },
    { ...result, total: 5001 },
    { ...result, offset: 3 },
    { ...result, outcomes: [held, { ...failed, row: 4 }] },
    { ...result, outcomes: [held, { ...failed, reason: "UPDATED" }] },
    { ...result, outcomes: [held, { ...failed, offerId: "foreign" }] },
  ]) {
    assert.throws(() => parseMerchantCatalogImportResult(invalid, actor, store, run), {
      code: "OWNER_RESPONSE_INVALID",
    });
  }
});


test("import actor context is a canonical owner string before dispatch and receipt admission", async t => {
  const invalidActors = [123, true, null, ["merchant-a"], {}, "", "a ", " a", "a\u0000b", "a\u0085b", "\uD800", "\u0639".repeat(65), "\u{1F600}".repeat(33), "a".repeat(129)];
  const validActors = ["merchant-a", "\u0639".repeat(64), "\u{1F600}".repeat(32), "\uFEFFactor", "a\uFFFDb", "a b", "a".repeat(128)];
  for (const id of validActors) assert.equal(parseMerchantCatalogImportResult({ ...complete, actorId: id }, id, store, run).actorId, id);
  for (const id of invalidActors) assert.throws(() => parseMerchantCatalogImportResult({ ...complete, actorId: id }, id, store, run), { status: 502, code: "OWNER_RESPONSE_INVALID" });
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("invalid actor must not dispatch"));
  for (const id of invalidActors) for (const method of ["GET", "PUT", "PATCH"]) {
    await assert.rejects(merchantCatalogImport("http://127.0.0.1:3202", id, store, run, fixtureBearer, method, new AbortController().signal, method === "PUT" ? change : undefined), { status: 400, code: "INVALID_REQUEST" });
  }
  assert.equal(fetch.mock.callCount(), 0);
});


test("import receipt and dispatch share exact Store and run context admission", async t => {
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("invalid scope must not dispatch"));
  for (const [badStore, badRun] of [[123, run], [["store-a"], run], ["../store", run], [store, null], [store, [run]], [store, "short"]]) {
    assert.throws(() => parseMerchantCatalogImportResult({ ...complete, storeId: badStore, runId: badRun }, actor, badStore, badRun), { status: 502, code: "OWNER_RESPONSE_INVALID" });
    await assert.rejects(merchantCatalogImport("http://127.0.0.1:3202", actor, badStore, badRun, fixtureBearer, "GET", new AbortController().signal), { status: 400, code: "INVALID_REQUEST" });
  }
  assert.equal(fetch.mock.callCount(), 0);
});


test("manifest admission enforces dense rows, exact shape and wire byte budget", async t => {
  const sparse = new Array(2);
  sparse[0] = change.rows[0];
  sparse.extra = true;
  const oversized = Array.from({ length: 2050 }, (_, index) => ({
    row: index + 2, name: "a".repeat(4096), priceYer: "1", stockUnits: "0",
  }));
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("invalid manifest must not dispatch"));
  for (const invalid of [null, { ...change, extra: true }, { ...change, rows: sparse },
    { ...change, rows: [null] }, { ...change, rows: [{ ...change.rows[1], row: 2, extra: true }] },
    { ...change, rows: oversized }]) {
    assert.equal(validMerchantCatalogImportChange(invalid), false);
    await assert.rejects(merchantCatalogImport("http://127.0.0.1:3202", actor, store, run, fixtureBearer, "PUT", new AbortController().signal, invalid), { code: "INVALID_REQUEST" });
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("receipt admission rejects malformed structures and mismatched start commitments", async t => {
  for (const invalid of [null, { ...complete, extra: true }, { ...complete, outcomes: [null, complete.outcomes[1]] }]) {
    assert.throws(() => parseMerchantCatalogImportResult(invalid, actor, store, run), { code: "OWNER_RESPONSE_INVALID" });
  }
  let reply = initial;
  t.mock.method(globalThis, "fetch", async () => Response.json(reply, { headers: { "Cache-Control": "no-store" } }));
  for (const wrong of [{ ...initial, sourceSha256: "b".repeat(64) }, { ...initial, total: 3 }]) {
    reply = wrong;
    await assert.rejects(merchantCatalogImport("http://127.0.0.1:3202", actor, store, run, fixtureBearer, "PUT", new AbortController().signal, change), { code: "OPERATION_RESULT_UNKNOWN" });
  }
});

test("receipt totals cover all durable outcomes and reject contradictory counts", () => {
  const { accepted: _missing, ...missing } = complete;
  for (const invalid of [missing, { ...complete, accepted: -1 }, { ...complete, held: 0.5 },
    { ...complete, failed: 1 }, { ...complete, accepted: 0, held: 2 }]) {
    assert.throws(() => parseMerchantCatalogImportResult(invalid, actor, store, run), { code: "OWNER_RESPONSE_INVALID" });
  }
  const last = { ...initial, total: 26, processed: 26, accepted: 25, held: 1, offset: 25,
    outcomes: [{ row: 27, status: "HELD", reason: "UNSELECTED" }] };
  assert.deepEqual(parseMerchantCatalogImportResult(last, actor, store, run), last);
});

test("advance acknowledges the actual committed chunk, including completed retry", async t => {
  const result = { ...initial, total: 26, processed: 26, held: 26, offset: 25,
    outcomes: [{ row: 27, status: "HELD", reason: "UNSELECTED" }] };
  let reply = result;
  t.mock.method(globalThis, "fetch", async () => Response.json(reply, { headers: { "Cache-Control": "no-store" } }));
  const advance = () => merchantCatalogImport("http://127.0.0.1:3202", actor, store, run, fixtureBearer, "PATCH", new AbortController().signal);
  assert.deepEqual(await advance(), result);
  reply = { ...result, offset: 26, outcomes: [] };
  assert.deepEqual(await advance(), reply);
  reply = { ...result, offset: 24, outcomes: [{ row: 26, status: "HELD", reason: "UNSELECTED" }, ...result.outcomes] };
  await assert.rejects(advance(), { code: "OPERATION_RESULT_UNKNOWN" });
});

test("catalog import manifests admit only own plain data without invoking accessors", async t => {
  let reads = 0;
  const accessor = (value, key) => Object.defineProperty({...value}, key, {
    enumerable: true, get() { reads++; return value[key]; },
  });
  const hidden = value => Object.defineProperty({...value}, "private", {value: true});
  const symbol = value => ({...value, [Symbol("private")]: true});
  const arrayAccessor = Object.defineProperty([...change.rows], "0", {
    enumerable: true, get() { reads++; return change.rows[0]; },
  });
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("invalid manifest must not dispatch"));
  for (const input of [
    accessor(change, "sourceSha256"), hidden(change), symbol(change),
    {...change,rows:[accessor(change.rows[0],"offerId"),change.rows[1]]},
    {...change,rows:[hidden(change.rows[0]),change.rows[1]]},
    {...change,rows:[symbol(change.rows[0]),change.rows[1]]},
    {...change,rows:arrayAccessor},
    {...change,rows:Object.defineProperty([...change.rows], "private", {value:true})},
    {...change,rows:Object.assign([...change.rows], {[Symbol("private")]:true})},
    {...change,rows:[Object.assign(Object.create({offerId:"of-draft"}),change.rows[1],{row:2})]},
  ]) {
    assert.equal(validMerchantCatalogImportChange(input),false);
    await assert.rejects(merchantCatalogImport("http://127.0.0.1:3202",actor,store,run,fixtureBearer,"PUT",new AbortController().signal,input),{code:"INVALID_REQUEST"});
  }
  assert.equal(reads,0);
  assert.equal(fetch.mock.callCount(),0);
});

test("catalog import receipt snapshots reject non-data records and arrays without invoking accessors", () => {
  let reads=0;
  const accessor=(value,key)=>Object.defineProperty({...value},key,{enumerable:true,get(){reads++;return value[key];}});
  const hidden=value=>Object.defineProperty({...value},"private",{value:true});
  const symbol=value=>({...value,[Symbol("private")]:true});
  for(const value of [
    accessor(complete,"actorId"),hidden(complete),symbol(complete),
    {...complete,outcomes:[accessor(complete.outcomes[0],"resultVersion"),complete.outcomes[1]]},
    {...complete,outcomes:[hidden(complete.outcomes[0]),complete.outcomes[1]]},
    {...complete,outcomes:[symbol(complete.outcomes[0]),complete.outcomes[1]]},
    {...complete,outcomes:Object.defineProperty([...complete.outcomes],"0",{enumerable:true,get(){reads++;return complete.outcomes[0];}})},
    {...complete,outcomes:Object.defineProperty([...complete.outcomes],"private",{value:true})},
    {...complete,outcomes:Object.assign([...complete.outcomes],{[Symbol("private")]:true})},
  ]) assert.throws(()=>parseMerchantCatalogImportResult(value,actor,store,run),{code:"OWNER_RESPONSE_INVALID"});
  assert.equal(reads,0);
  const input=structuredClone(complete);
  const accepted=parseMerchantCatalogImportResult(input,actor,store,run);
  input.outcomes[0].offerId="changed";
  assert.deepEqual(accepted,complete);
});

test("manifest admission includes the owner Go JSON escape byte budget", async t => {
  const limit = 8 * 1024 * 1024;
  const cases = [
    { name: "<".repeat(4096), below: 340, above: 341 },
    { name: "<>&\u2028\u2029".repeat(455), below: 610, above: 615 },
  ];
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("oversized owner representation must not dispatch"));
  for (const { name, below, above } of cases) {
    const make = count => ({ sourceSha256, rows: Array.from({ length: count }, (_, index) =>
      ({ row: index + 2, name, priceYer: "1", stockUnits: "0" })) });
    const valid = make(below);
    const oversized = make(above);
    assert.ok(Buffer.byteLength(JSON.stringify(oversized)) < limit);
    assert.equal(validMerchantCatalogImportChange(valid), true);
    assert.equal(validMerchantCatalogImportChange(oversized), false);
    await assert.rejects(merchantCatalogImport("http://127.0.0.1:3202", actor, store, run, fixtureBearer, "PUT",
      new AbortController().signal, oversized), { code: "INVALID_REQUEST" });
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("import admission refuses progress outside a committed chunk for all methods", async t => {
  const manifest = { sourceSha256, rows: Array.from({ length: 26 }, (_, i) => ({ row: i + 2, name: "Item " + i, priceYer: "1", stockUnits: "1" })) };
  const result = { ...initial, total: 26, processed: 1, held: 1, outcomes: [{ row: 2, status: "HELD", reason: "UNSELECTED" }] };
  assert.throws(() => parseMerchantCatalogImportResult(result, actor, store, run), { code: "OWNER_RESPONSE_INVALID" });
  t.mock.method(globalThis, "fetch", async () => Response.json(result, { headers: { "Cache-Control": "no-store" } }));
  for (const method of ["GET", "PUT", "PATCH"]) {
    await assert.rejects(merchantCatalogImport("http://127.0.0.1:3202", actor, store, run, fixtureBearer, method,
      new AbortController().signal, method === "PUT" ? manifest : undefined),
    { code: method === "GET" ? "OWNER_RESPONSE_INVALID" : "OPERATION_RESULT_UNKNOWN" });
  }
});

test("import replay cannot accept an offer selected twice even across chunks", async t => {
  const rows = Array.from({ length: 26 }, (_, i) => ({ row: i + 2, name: "Item " + i, priceYer: "1", stockUnits: "1" }));
  rows[0] = { ...rows[0], offerId: "of-a", expectedVersion: 1 };
  rows[25] = { ...rows[25], offerId: "of-a", expectedVersion: 2 };
  const outcomes = rows.slice(0,25).map(row => ({ row:row.row, status:"HELD", reason:"UNSELECTED" }));
  outcomes[0] = { row:2, status:"ACCEPTED", reason:"UPDATED", offerId:"of-a", resultVersion:2 };
  const result = { ...initial, total:26, processed:25, accepted:1, held:24, outcomes };
  let reply = result;
  t.mock.method(globalThis,"fetch",async()=>Response.json(reply,{headers:{"Cache-Control":"no-store"}}));
  const replay = () => merchantCatalogImport("http://127.0.0.1:3202",actor,store,run,fixtureBearer,"PUT",new AbortController().signal,{sourceSha256,rows});
  await assert.rejects(replay(),{code:"OPERATION_RESULT_UNKNOWN"});
  for (const reason of ["DUPLICATE", "INVALID_VALUES"]) {
    reply = { ...result, accepted:0, held:25, outcomes:[{row:2,status:"HELD",reason}, ...outcomes.slice(1)] };
    assert.deepEqual(await replay(), reply);
  }
  reply = { ...result, accepted:0, held:24, failed:1, outcomes:[{row:2,status:"FAILED",reason:"OPERATION_CONFLICT"}, ...outcomes.slice(1)] };
  await assert.rejects(replay(),{code:"OPERATION_RESULT_UNKNOWN"});
});

test("import readback rejects two accepted rows for the same offer within any visible page", () => {
  const outcomes = [
    {row:2,status:"ACCEPTED",reason:"UPDATED",offerId:"of-a",resultVersion:2},
    {row:3,status:"ACCEPTED",reason:"UPDATED",offerId:"of-a",resultVersion:3},
  ];
  const result = { ...initial, processed:2, accepted:2, outcomes };
  assert.throws(() => parseMerchantCatalogImportResult(result,actor,store,run),{code:"OWNER_RESPONSE_INVALID"});
  const valid = { ...result, outcomes:[outcomes[0], {...outcomes[1],offerId:"of-b"}] };
  assert.deepEqual(parseMerchantCatalogImportResult(valid,actor,store,run),valid);
});
