import assert from "node:assert/strict";
import { test } from "node:test";
import {
  evaluateDeliveryServiceability, getCustomerAddress,
  listCustomerAddresses, normalizeCustomerAddressChange, parseCustomerAddress, parseCustomerAddressPage,
  parseCustomerAddressResult, parseDeliveryServiceability, saveCustomerAddress,
  validCustomerAddressChange,
} from "./customer-addresses.ts";

import { isCustomerAddressId } from "./wire-values.ts";

const bearer = Buffer.alloc(32, 14).toString("base64url");
const origin = "http://127.0.0.1:3202";
const actor = "customer-a";
const id = "addr-00000000000000000000000000000001";
const otherId = "addr-00000000000000000000000000000002";
const change = { cityId: "sanaa", label: "بيت", details: "عنوان اصطناعي", latitude: 15.3, longitude: 44.2, expectedVersion: 0 };
const { expectedVersion: _version, ...fields } = change;
const address = { id, ...fields, version: 1 };
const page = { actorId: actor, items: [address] };
const receipt = { actorId: actor, address, replay: false };
const read = { actorId: actor, address };
const json = data => Response.json(data, { headers: { "Cache-Control": "no-store" } });
const invalid = { code: "OWNER_RESPONSE_INVALID" };
const unknown = { code: "OPERATION_RESULT_UNKNOWN" };

test("generated address routes bind bearer, omit cookies and dispatch exact data", async t => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push([url.toString(), init.method, init.credentials]);
    assert.equal(init.headers.Authorization, "Bearer " + bearer);
    if (init.method === "PUT") {
      assert.deepEqual(JSON.parse(init.body), change);
      return json(receipt);
    }
    return json(url.endsWith(id) ? read : page);
  });
  assert.deepEqual(await listCustomerAddresses(origin, bearer, actor), page);
  assert.deepEqual(await getCustomerAddress(origin, bearer, actor, id), read);
  assert.deepEqual(await saveCustomerAddress(origin, bearer, actor, id, change), receipt);
  assert.deepEqual(calls, [
    [origin + "/v1/addresses", "GET", "omit"],
    [origin + "/v1/addresses/" + id, "GET", "omit"],
    [origin + "/v1/addresses/" + id, "PUT", "omit"],
  ]);
});

test("address reads require canonical owner fields, actor, version, resource and cursor", () => {
  assert.deepEqual(parseCustomerAddress(read, actor, id), read);
  assert.deepEqual(parseCustomerAddressPage(page, actor), page);
  for (const bad of [
    { ...read, actorId: "customer-b" }, { ...read, replay: false },
    ...[{ id: otherId }, { latitude: 91 }, { version: 0 }, { label: " بيت " }, { details: "\u0085" }].map(v => ({ ...read, address: { ...address, ...v } })),
  ]) assert.throws(() => parseCustomerAddress(bad, actor, id), invalid);
  for (const bad of [
    { ...page, actorId: "customer-b" }, { ...page, items: [address, address] },
    { ...page, items: [{ ...address, longitude: 181 }] },
    { ...page, items: [{ ...address, recipientPhone: "private" }] },
    { ...page, nextCursor: id }, { ...page, nextCursor: undefined },
    { ...page, items: [{ ...address, label: " بيت " }] },
  ]) assert.throws(() => parseCustomerAddressPage(bad, actor), invalid);
  assert.throws(() => parseCustomerAddressPage(page, actor, id), invalid);
  const items = Array.from({ length: 20 }, (_, i) => ({ ...address, id: "addr-" + (i + 1).toString(16).padStart(32, "0") }));
  const full = { actorId: actor, items, nextCursor: items.at(-1).id };
  assert.deepEqual(parseCustomerAddressPage(full, actor), full);
  assert.throws(() => parseCustomerAddressPage({ ...full, nextCursor: id }, actor), invalid);
});

test("receipt binds normalized submitted fields, version, actor and resource", () => {
  assert.deepEqual(parseCustomerAddressResult(receipt, actor, id, change), receipt);
  assert.deepEqual(parseCustomerAddressResult({ ...receipt, replay: true }, actor, id, change), { ...receipt, replay: true });
  for (const bad of [
    { ...receipt, actorId: "customer-b" }, { ...receipt, replay: 1 },
    ...[{ id: otherId }, { version: 2 }, { label: "changed" }, { cityId: "aden" }, { latitude: 0 }, { longitude: 0 }, { details: "changed" }].map(v => ({ ...receipt, address: { ...address, ...v } })),
  ]) assert.throws(() => parseCustomerAddressResult(bad, actor, id, change), unknown);
});

test("normalization follows Go White_Space, preserving BOM and rejecting blank normalized values", async t => {
  const submitted = { ...change, label: "\u0085بيت\u0085", details: "\ufeffعنوان" };
  const normalized = { ...submitted, label: "بيت" };
  const saved = { ...receipt, address: { ...address, label: normalized.label, details: normalized.details } };
  assert.equal(validCustomerAddressChange(submitted), true);
  assert.equal(validCustomerAddressChange({ ...change, label: "\ufeff" }), true);
  assert.equal(validCustomerAddressChange({ ...change, label: "\u0085" }), false);
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    assert.deepEqual(JSON.parse(init.body), normalized);
    return json(saved);
  });
  assert.deepEqual(await saveCustomerAddress(origin, bearer, actor, id, submitted), saved);
  assert.deepEqual(parseCustomerAddressResult(saved, actor, id, submitted), saved);
});

test("receipt is bound to dispatched immutable snapshot even when caller changes its draft", async t => {
  const draft = { ...change };
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    assert.deepEqual(JSON.parse(init.body), change);
    draft.label = "new draft";
    draft.expectedVersion = 42;
    return json(receipt);
  });
  assert.deepEqual(await saveCustomerAddress(origin, bearer, actor, id, draft), receipt);
});

test("invalid inputs fail before dispatch; lost acknowledgement remains unknown", async t => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => { calls++; throw new Error("lost acknowledgement"); });
  for (const v of [
    null, { ...change, latitude: NaN }, { ...change, longitude: 181 },
    { ...change, expectedVersion: -1 }, { ...change, expectedVersion: Number.MAX_SAFE_INTEGER },
    { ...change, actorId: "customer-b" }, { ...change, label: "\u0000" },
    { ...change, label: "\ud800" }, { ...change, label: "x".repeat(81) },
    { ...change, details: "x".repeat(301) }, { ...change, cityId: "sanaa\n" },
  ]) await assert.rejects(saveCustomerAddress(origin, bearer, actor, id, v), { code: "INVALID_REQUEST" });
  assert.equal(isCustomerAddressId(id + "\n"), false);
  await assert.rejects(getCustomerAddress(origin, bearer, actor, "invalid"), { code: "INVALID_REQUEST" });
  await assert.rejects(listCustomerAddresses(origin, bearer, actor, "invalid"), { code: "INVALID_REQUEST" });
  await assert.rejects(listCustomerAddresses(origin, "invalid", actor), { code: "UNAUTHENTICATED" });
  assert.equal(calls, 0);
  await assert.rejects(saveCustomerAddress(origin, bearer, actor, id, change), unknown);
  assert.equal(calls, 1);
});

test("serviceability binds geographic evidence and exact owner route", async t => {
  const value = { actorId: actor, storeId: "store-a", addressId: id, status: "SERVICEABLE", evidence: {
    storeCityId: "sanaa", addressCityId: "sanaa", addressVersion: 1, policyVersion: 2, radiusMetres: 30000, distanceMetres: 30000,
  } };
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (input, init) => {
    calls++;
    assert.equal(input.toString(), origin + "/v1/carts/store-a/serviceability?addressId=" + id);
    assert.equal(init.method, "GET");
    assert.equal(init.credentials, "omit");
    return json(value);
  });
  assert.deepEqual(await evaluateDeliveryServiceability(origin, bearer, actor, "store-a", id), value);
  const distanceFeeEstimate = { policyVersion: 2, distanceMetres: 30000, feeYer: "450" };
  const priced = { ...value, distanceFeeEstimate };
  assert.deepEqual(parseDeliveryServiceability(priced, actor, "store-a", id), priced);
  for (const bad of [
    { ...value, actorId: "customer-b" }, { ...value, addressId: otherId }, { ...value, storeId: "store-b" },
    { ...value, status: "UNAVAILABLE" }, { ...value, status: "UNSERVICEABLE" },
    ...[{ distanceMetres: 30001 }, { addressCityId: "aden" }, { latitude: 15.3 }, { policyVersion: 0 }, { distanceMetres: -1 }, { radiusMetres: 2147483648 }].map(v => ({ ...value, evidence: { ...value.evidence, ...v } })),
  ]) assert.throws(() => parseDeliveryServiceability(bad, actor, "store-a", id), invalid);
  const unavailable = { actorId: actor, storeId: "store-a", addressId: id, status: "UNAVAILABLE" };
  assert.deepEqual(parseDeliveryServiceability(unavailable, actor, "store-a", id), unavailable);
  const outside = { ...value, status: "UNSERVICEABLE", evidence: { ...value.evidence, distanceMetres: 30001 } };
  assert.deepEqual(parseDeliveryServiceability(outside, actor, "store-a", id), outside);
  for (const bad of [
    { ...outside, distanceFeeEstimate }, { ...unavailable, distanceFeeEstimate },
    ...[{ policyVersion: 3 }, { distanceMetres: 29999 }, { feeYer: "9.5" }].map(change =>
      ({ ...value, distanceFeeEstimate: { ...distanceFeeEstimate, ...change } })),
  ]) assert.throws(() => parseDeliveryServiceability(bad, actor, "store-a", id), invalid);
  await assert.rejects(evaluateDeliveryServiceability(origin, bearer, actor, "store-a", "invalid"), { code: "INVALID_REQUEST" });
  assert.equal(calls, 1);
});

test("address scope cannot be established by matching invalid actor references", async t => {
  const badActors = ["", " actor", "actor\u0085", "a\u0000b", "a".repeat(129), "\u0639".repeat(65), "\ud800", ["actor"]];
  const network = t.mock.method(globalThis, "fetch", async () => json(page));
  for (const bad of badActors) {
    assert.throws(() => parseCustomerAddressPage({ ...page, actorId: bad }, bad), invalid);
    assert.throws(() => parseCustomerAddress({ ...read, actorId: bad }, bad, id), invalid);
    assert.throws(() => parseCustomerAddressResult({ ...receipt, actorId: bad }, bad, id, change), unknown);
    assert.throws(() => parseDeliveryServiceability({ actorId: bad, storeId: "store-a", addressId: id, status: "UNAVAILABLE" }, bad, "store-a", id), invalid);
    for (const invoke of [
      () => listCustomerAddresses(origin, bearer, bad),
      () => getCustomerAddress(origin, bearer, bad, id),
      () => saveCustomerAddress(origin, bearer, bad, id, change),
      () => evaluateDeliveryServiceability(origin, bearer, bad, "store-a", id),
    ]) await assert.rejects(invoke(), { status: 401, code: "UNAUTHENTICATED" });
  }
  assert.equal(network.mock.callCount(), 0);
  for (const valid of ["a".repeat(128), "\u0639".repeat(64), "\ufeffactor"]) {
    const scoped = { ...page, actorId: valid };
    assert.deepEqual(parseCustomerAddressPage(scoped, valid), scoped);
  }
});

test("address and geographic receipt parsers reject invalid requested selectors independently", () => {
  for (const after of [null, 7, ["a"], "a", id+"\n"]) assert.throws(() => parseCustomerAddressPage(page, actor, after), invalid);
  for (const storeId of ["../store", "", ["store-a"]]) {
    assert.throws(() => parseDeliveryServiceability({ actorId: actor, storeId, addressId: id, status: "UNAVAILABLE" }, actor, storeId, id), invalid);
  }
  assert.throws(() => parseDeliveryServiceability({ actorId: actor, storeId: "store-a", addressId: "bad", status: "UNAVAILABLE" }, actor, "store-a", "bad"), invalid);
});

test("address commands and receipts accept only exact own enumerable scalar data", async t => {
  let evaluated = 0;
  const getter = { ...change };
  Object.defineProperty(getter, "label", { enumerable: true, get() { evaluated++; return change.label; } });
  const hidden = { ...change };
  Object.defineProperty(hidden, "extra", { value: true });
  const symbol = { ...change, [Symbol("extra")]: true };
  const inherited = Object.assign(Object.create({ toJSON() { throw Error("unexpected serializer"); } }), change);
  const mock = t.mock.method(globalThis, "fetch", async () => json(receipt));
  for (const candidate of [getter, hidden, symbol, inherited]) {
    assert.equal(validCustomerAddressChange(candidate), false);
    await assert.rejects(saveCustomerAddress(origin, bearer, actor, id, candidate), { status: 400, code: "INVALID_REQUEST" });
  }
  assert.equal(evaluated, 0);
  assert.equal(mock.mock.callCount(), 0);
  const received = { ...address };
  Object.defineProperty(received, "extra", { value: true });
  assert.throws(() => parseCustomerAddress({ ...read, address: received }, actor, id), invalid);
  const pageResult = parseCustomerAddressPage(page, actor);
  assert.notEqual(pageResult, page);
  assert.notEqual(pageResult.items[0], address);
});

test("address normalization checks the canonical text length after owner whitespace normalization", async t => {
  const padded = { ...change, label: " ".repeat(80) + "x".repeat(80), details: " ".repeat(300) + "y".repeat(300) };
  assert.equal(validCustomerAddressChange(padded), true);
  const expected = { ...change, label: "x".repeat(80), details: "y".repeat(300) };
  const saved = { ...receipt, address: { ...address, label: expected.label, details: expected.details } };
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    assert.deepEqual(JSON.parse(init.body), expected);
    return json(saved);
  });
  assert.deepEqual(await saveCustomerAddress(origin, bearer, actor, id, padded), saved);
});

test("owner text normalization rejects oversized interior whitespace in linear time", () => {
  const start = performance.now();
  assert.equal(normalizeCustomerAddressChange({ ...change, label: "a" + " ".repeat(100_000) + "b" }), undefined);
  assert.ok(performance.now() - start < 2500, "normalization must not rescan interior whitespace");
  const padded = { ...change, label: "\u0085".repeat(100_000) + change.label + "\u3000".repeat(100_000) };
  assert.deepEqual(normalizeCustomerAddressChange(padded), change);
  assert.equal(normalizeCustomerAddressChange({ ...change, label: " ".repeat(100_000) }), undefined);
});

test("address commands and owner projections capture exact data without rereading hostile inputs", () => {
  let calls = 0;
  const fail = () => { calls++; throw new Error("unexpected execution"); };
  for (const items of [
    Object.assign([address], {extra:true}),
    Object.assign([address], {[Symbol.iterator]:fail}),
    Object.defineProperty([address], "0", {get:fail, enumerable:true}),
    Array(1),
  ]) {
    assert.throws(() => parseCustomerAddressPage({...page,items},actor),invalid);
  }
  assert.deepEqual(normalizeCustomerAddressChange(new Proxy(change,{get:fail})),change);
  assert.deepEqual(parseCustomerAddressPage(new Proxy(page,{get:fail}),actor),page);
  assert.deepEqual(parseCustomerAddress(new Proxy(read,{get:fail}),actor,id),read);
  assert.deepEqual(parseCustomerAddressResult(new Proxy(receipt,{get:fail}),actor,id,change),receipt);
  const evidence = {storeCityId:"sanaa",addressCityId:"sanaa",addressVersion:1,policyVersion:1,radiusMetres:1000,distanceMetres:100};
  const service = {actorId:actor,storeId:"store-a",addressId:id,status:"SERVICEABLE",evidence};
  assert.deepEqual(parseDeliveryServiceability({...service,evidence:new Proxy(evidence,{get:fail})},actor,"store-a",id),service);
  assert.equal(calls,0);
});

test("full contracted address page admits escaped Unicode within the bounded owner response", async t => {
  const items = Array.from({ length: 20 }, (_, i) => ({
    ...address, id: "addr-" + (i + 1).toString(16).padStart(32, "0"), cityId: "a".repeat(64),
    label: "\u{1f600}".repeat(80), details: "\u{1f600}".repeat(300), version: Number.MAX_SAFE_INTEGER,
  }));
  const full = { actorId: actor, items, nextCursor: items.at(-1).id };
  const raw = JSON.stringify(full).replaceAll("\u{1f600}", "\\ud83d\\ude00");
  assert.ok(Buffer.byteLength(raw) > 32768);
  let body = raw;
  t.mock.method(globalThis, "fetch", async () => new Response(body, { headers: {
    "Content-Type": "application/json", "Cache-Control": "no-store",
  } }));
  assert.deepEqual(await listCustomerAddresses(origin, bearer, actor), full);
  body = raw.padEnd(128 * 1024, " ");
  assert.deepEqual(await listCustomerAddresses(origin, bearer, actor), full);
  body += " ";
  await assert.rejects(listCustomerAddresses(origin, bearer, actor), invalid);
  body = JSON.stringify({ ...full, items: [...items, { ...items.at(-1), id: "addr-" + "f".repeat(32) }] });
  await assert.rejects(listCustomerAddresses(origin, bearer, actor), invalid);
});


test("address owner projections retain immutable admitted facts across all native and browser consumers", () => {
  const items = Array.from({length:20}, (_,i) => ({...address,id:"addr-"+(i+1).toString(16).padStart(32,"0")}));
  const complete = parseCustomerAddressPage(page,actor);
  const continued = parseCustomerAddressPage({actorId:actor,items,nextCursor:items.at(-1).id},actor);
  const saved = parseCustomerAddressResult(receipt,actor,id,change);
  const found = parseCustomerAddress(read,actor,id);
  const service = {actorId:actor,storeId:"store-a",addressId:id,status:"SERVICEABLE",evidence:{storeCityId:"sanaa",addressCityId:"sanaa",addressVersion:1,policyVersion:2,radiusMetres:30000,distanceMetres:30000}};
  const priced = parseDeliveryServiceability({...service,distanceFeeEstimate:{policyVersion:2,distanceMetres:30000,feeYer:"450"}},actor,"store-a",id);
  const denied = parseDeliveryServiceability({...service,status:"UNSERVICEABLE",evidence:{...service.evidence,distanceMetres:30001}},actor,"store-a",id);
  const unavailable = parseDeliveryServiceability({actorId:actor,storeId:"store-a",addressId:id,status:"UNAVAILABLE"},actor,"store-a",id);
  const normalized = normalizeCustomerAddressChange(change);
  const nodes = [normalized,complete,complete.items,complete.items[0],continued,continued.items,...continued.items,saved,saved.address,found,found.address,priced,priced.evidence,priced.distanceFeeEstimate,denied,denied.evidence,unavailable];
  assert.deepEqual(nodes.map(Object.isFrozen),nodes.map(()=>true));
  assert.throws(()=>{priced.evidence.addressVersion=999;},TypeError);
  assert.throws(()=>{priced.distanceFeeEstimate.feeYer="1";},TypeError);
  assert.throws(()=>complete.items.push(address),TypeError);
  assert.throws(()=>{found.address.latitude=0;},TypeError);
  assert.deepEqual(found,read);
  assert.deepEqual(saved,receipt);
});
