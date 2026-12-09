import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import YAML from "yaml";
import {
  captainInterestFilterQuery,
  captainInterestRequiresPlate,
  captainPhoneTypes,
  captainVehicleTypes,
  isOperatorCaptainInterest,
  listOperatorCaptainInterest,
  markOperatorCaptainInterestContacted,
  submitCaptainInterest,
  validCaptainInterest,
} from "./captain-interest.ts";

const origin = "http://127.0.0.1:33113";
const bearer = Buffer.alloc(32, 5).toString("base64url");
const candidate = {
  name: "Test Captain", phone: "771234567", city: "Sanaa", district: "Test District",
  vehicleType: "MOTORCYCLE", plateRegistered: true, phoneType: "SMART", experienced: false,
};
const record = { ...candidate, id: 13, contacted: false, createdAt: "2026-11-23T00:00:00Z" };
const reply = (data, status = 200) => Response.json(data, { status, headers: { "Cache-Control": "no-store" } });

test("public intake sends only contact details without a session", async t => {
  const network = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(String(url), origin + "/v1/captain-interest");
    assert.equal(init.method, "POST");
    assert.equal(init.credentials, "omit");
    assert.equal(init.redirect, "error");
    assert.equal(init.cache, "no-store");
    assert.ok(!Object.hasOwn(init.headers, "Authorization"));
    assert.deepEqual(JSON.parse(init.body), candidate);
    return reply({ received: true }, 202);
  });
  assert.equal(await submitCaptainInterest(origin, candidate), undefined);
  assert.equal(network.mock.callCount(), 1);
});

test("invalid public contact data never reaches the owner", async t => {
  const network = t.mock.method(globalThis, "fetch", async () => assert.fail("invalid data sent"));
  for (const invalid of [
    { ...candidate, phone: "123" },
    { ...candidate, status: "APPROVED" },
    { ...candidate, role: "captain" },
    { ...candidate, name: "x" },
    { ...candidate, name: "a".repeat(101) },
    { ...candidate, vehicleType: "BICYCLE", plateRegistered: true },
    { ...candidate, experienced: false, experienceDetails: "Not allowed" },
  ]) {
    assert.equal(validCaptainInterest(invalid), false);
    await assert.rejects(submitCaptainInterest(origin, invalid), { code: "INVALID_REQUEST" });
  }
  assert.equal(network.mock.callCount(), 0);
});

test("public receipt never admits an account or an ambiguous result", async t => {
  for (const [response, code] of [
    [reply({ received: true, actorId: "unexpected" }, 202), "OPERATION_RESULT_UNKNOWN"],
    [reply({ received: false }, 202), "OPERATION_RESULT_UNKNOWN"],
    [reply({ received: true }, 200), "OPERATION_RESULT_UNKNOWN"],
    [reply({ error: "RATE_LIMITED" }, 429), "RATE_LIMITED"],
    [reply({}, 429), "OPERATION_RESULT_UNKNOWN"],
    [reply({ error: "INVALID_REQUEST" }, 400), "INVALID_REQUEST"],
    [reply({}, 400), "OPERATION_RESULT_UNKNOWN"],
  ]) {
    const network = t.mock.method(globalThis, "fetch", async () => response);
    await assert.rejects(submitCaptainInterest(origin, candidate), { code });
    assert.equal(network.mock.callCount(), 1);
    network.mock.restore();
  }
});

test("private list and contact use exact owner paths and the supplied bearer", async t => {
  const calls = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(init.headers.Authorization, "Bearer " + bearer);
    assert.equal(init.credentials, "omit");
    assert.equal(init.cache, "no-store");
    if (init.method === "GET") {
      const target = new URL(url);
      assert.equal(target.origin + target.pathname, origin + "/v1/operators/captain-interest");
      assert.deepEqual(Object.fromEntries(target.searchParams), { limit: "20", before: "14", city: "Sanaa", vehicle: "MOTORCYCLE", contacted: "false" });
      return reply({ items: [record] });
    }
    assert.equal(init.method, "PATCH");
    assert.equal(String(url), origin + "/v1/operators/captain-interest/13/contact");
    assert.deepEqual(JSON.parse(init.body), { contacted: true });
    return reply({ ...record, contacted: true });
  });
  assert.deepEqual(await listOperatorCaptainInterest(origin, bearer, { before: 14, city: "Sanaa", vehicle: "MOTORCYCLE", contacted: false }), { items: [record] });
  assert.deepEqual(await markOperatorCaptainInterestContacted(origin, bearer, 13), { ...record, contacted: true });
  assert.equal(calls.mock.callCount(), 2);
});

test("private request rejects malformed bounds and missing credentials without network", async t => {
  const network = t.mock.method(globalThis, "fetch", async () => assert.fail("invalid data sent"));
  for (const options of [{ limit: 0 }, { limit: 51 }, { before: 0 }, { city: "x" }, { vehicle: "OTHER" }]) {
    await assert.rejects(listOperatorCaptainInterest(origin, bearer, options), { code: "INVALID_REQUEST" });
  }
  await assert.rejects(markOperatorCaptainInterestContacted(origin, bearer, 0), { code: "INVALID_REQUEST" });
  await assert.rejects(listOperatorCaptainInterest(origin, ""), { code: "UNAUTHENTICATED" });
  assert.equal(network.mock.callCount(), 0);
});

test("private read rejects unexpected fields, duplicate records and invalid cursor", async t => {
  for (const body of [
    { items: [{ ...record, role: "captain" }] },
    { items: [record, record] },
    { items: [record], nextCursor: "0" },
    { items: [{ ...record, id: -1 }] },
    { items: [{ ...record, contacted: "false" }] },
  ]) {
    const network = t.mock.method(globalThis, "fetch", async () => reply(body));
    await assert.rejects(listOperatorCaptainInterest(origin, bearer), { code: "OWNER_RESPONSE_INVALID" });
    network.mock.restore();
  }
});

test("contact acknowledgement must describe the requested candidate and completed contact", async t => {
  for (const body of [record, { ...record, id: 14, contacted: true }, { ...record, contacted: true, role: "captain" }]) {
    const network = t.mock.method(globalThis, "fetch", async () => reply(body));
    await assert.rejects(markOperatorCaptainInterestContacted(origin, bearer, 13), { code: "OPERATION_RESULT_UNKNOWN" });
    network.mock.restore();
  }
});

test("owner authorization failure stays a failure, not an empty list or contact success", async t => {
  const network = t.mock.method(globalThis, "fetch", async () => reply({ error: "FORBIDDEN" }, 403));
  await assert.rejects(listOperatorCaptainInterest(origin, bearer), { status: 403, code: "FORBIDDEN" });
  await assert.rejects(markOperatorCaptainInterestContacted(origin, bearer, 13), { status: 403, code: "FORBIDDEN" });
  assert.equal(network.mock.callCount(), 2);
});


test("interest input rejects malformed Unicode and out-of-domain fields", async t => {
  const network = t.mock.method(globalThis, "fetch", async () => assert.fail("invalid input sent"));
  for (const invalid of [
    { ...candidate, name: "Test\ud800 Captain" },
    { ...candidate, phone: candidate.phone + "\n" },
    { ...candidate, name: "😀".repeat(100), city: "😀".repeat(80), district: "😀".repeat(100), experienced: true, experienceDetails: "😀".repeat(201) },
  ]) {
    assert.equal(validCaptainInterest(invalid), false);
    await assert.rejects(submitCaptainInterest(origin, invalid), { code: "INVALID_REQUEST" });
  }
  assert.equal(network.mock.callCount(), 0);
});

test("interest list rejects invalid filter syntax before transport", async t => {
  const network = t.mock.method(globalThis, "fetch", async () => assert.fail("invalid filter sent"));
  for (const options of [{ contacted: "false" }, { city: "😀".repeat(81) }, { city: "A\ud800" }]) {
    await assert.rejects(listOperatorCaptainInterest(origin, bearer, options), { code: "INVALID_REQUEST" });
  }
  assert.equal(network.mock.callCount(), 0);
});

test("interest list admits only descending scoped rows and the exact page boundary", async t => {
  for (const [options, body] of [
    [{ before: 13 }, { items: [record] }],
    [{ city: "Aden" }, { items: [record] }],
    [{ vehicle: "BICYCLE" }, { items: [record] }],
    [{ contacted: true }, { items: [record] }],
    [{}, { items: [record, { ...record, id: 14 }] }],
    [{}, { items: [{ ...record, phone: "+967771234567" }] }],
    [{ limit: 1 }, { items: [record], nextCursor: "12" }],
    [{ limit: 2 }, { items: [record], nextCursor: "13" }],
    [{}, { items: [], nextCursor: "9007199254740992" }],
  ]) {
    const network = t.mock.method(globalThis, "fetch", async () => reply(body));
    await assert.rejects(listOperatorCaptainInterest(origin, bearer, options), { code: "OWNER_RESPONSE_INVALID" });
    network.mock.restore();
  }
});

test("valid maximum owner page including Go HTML escapes fits its contract-derived bound", async t => {
  const items = Array.from({ length: 50 }, (_, i) => ({
    ...record, id: 100 - i, phone: String(770000000 + i), name: "<".repeat(100),
    city: "<".repeat(80), district: "<".repeat(100), experienced: true, experienceDetails: "<".repeat(200),
  }));
  const body = { items, nextCursor: "51" };
  const json = JSON.stringify(body).replaceAll("<", "\\u003c");
  assert.ok(json.length > 32 * 1024);
  t.mock.method(globalThis, "fetch", async () => new Response(json, { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } }));
  assert.deepEqual(await listOperatorCaptainInterest(origin, bearer, { limit: 50 }), body);
});


test("interest validates contract shape and canonical optional fields", async t => {
  const network = t.mock.method(globalThis, "fetch", async (_url, init) => {
    const submitted = JSON.parse(init.body);
    assert.equal(submitted.vehicleType, "BICYCLE");
    assert.equal(submitted.experienceDetails, "");
    assert.ok(!Object.hasOwn(submitted, "plateRegistered"));
    return reply({ received: true }, 202);
  });
  const bike = { ...candidate, vehicleType: "BICYCLE", experienceDetails: "" };
  delete bike.plateRegistered;
  const valid = Object.assign(Object.create(null), bike);
  assert.equal(validCaptainInterest(valid), true);
  await submitCaptainInterest(origin, valid);
  for (const invalid of [null, [], "candidate", Object.create(candidate), { ...candidate, phone: 771234567 }]) {
    assert.equal(validCaptainInterest(invalid), false);
    await assert.rejects(submitCaptainInterest(origin, invalid), { code: "INVALID_REQUEST" });
  }
  assert.equal(network.mock.callCount(), 1);
});

test("interest interruption and malformed receipts never authorize repeat submission", async t => {
  const cancelled = new AbortController();
  cancelled.abort();
  const network = t.mock.method(globalThis, "fetch", async () => { throw Error("connection lost"); });
  await assert.rejects(submitCaptainInterest(origin, candidate, cancelled.signal), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(network.mock.callCount(), 0);
  await assert.rejects(submitCaptainInterest(origin, candidate), { code: "OPERATION_RESULT_UNKNOWN" });
  assert.equal(network.mock.callCount(), 1);
  network.mock.restore();
  for (const response of [
    reply(null, 202),
    reply([], 202),
    reply({ error: "INVALID_REQUEST" }, 429),
    reply({ error: "RATE_LIMITED", extra: true }, 429),
    new Response("not json", { status: 400, headers: { "Content-Type": "text/html", "Cache-Control": "no-store" } }),
  ]) {
    const transport = t.mock.method(globalThis, "fetch", async () => response);
    await assert.rejects(submitCaptainInterest(origin, candidate), { code: "OPERATION_RESULT_UNKNOWN" });
    transport.mock.restore();
  }
});

test("interest read requires an actual page object and array", async t => {
  for (const body of [null, [], { items: null }, { items: {}, nextCursor: "13" }, { items: [], extra: true }]) {
    const network = t.mock.method(globalThis, "fetch", async () => reply(body));
    await assert.rejects(listOperatorCaptainInterest(origin, bearer), { code: "OWNER_RESPONSE_INVALID" });
    network.mock.restore();
  }
});

test("shared interest filter query preserves scalar and encoded byte admission", () => {
  assert.equal(captainInterestFilterQuery().toString(), "limit=20");
  assert.equal(captainInterestFilterQuery({ city: "😀" }), null);
  assert.equal(captainInterestFilterQuery({ city: "😀".repeat(41) }).toString().length, 506);
  assert.ok(captainInterestFilterQuery({ city: "😀".repeat(42) }));
  assert.ok(captainInterestFilterQuery({ city: "😀".repeat(41), before: 13 }));
  const city = "😀".repeat(80);
  const full = captainInterestFilterQuery({ city, before: Number.MAX_SAFE_INTEGER, limit: 50, vehicle: "MOTORCYCLE", contacted: false });
  assert.deepEqual(Object.fromEntries(full), { limit: "50", before: String(Number.MAX_SAFE_INTEGER), city, vehicle: "MOTORCYCLE", contacted: "false" });
  assert.equal(captainInterestFilterQuery({ city: city + "x" }), null);
  assert.equal(captainInterestFilterQuery({ city: "\ufeffSanaa" }), null);
  assert.equal(captainInterestFilterQuery({ city: "A\ud800" }), null);
  assert.deepEqual(Object.fromEntries(captainInterestFilterQuery({ city: "Sanaa", contacted: false, before: 13 })),
    { limit: "20", before: "13", city: "Sanaa", contacted: "false" });
});

test("public intake admits the simultaneous maximum scalar domain", async t => {
  const input = {
    ...candidate, name: "😀".repeat(100), city: "😀".repeat(80),
    district: "😀".repeat(100), experienced: true, experienceDetails: "😀".repeat(200),
  };
  assert.ok(Buffer.byteLength(JSON.stringify(input)) > 2048);
  assert.equal(validCaptainInterest(input), true);
  const network = t.mock.method(globalThis, "fetch", async (_url, init) => {
    assert.deepEqual(JSON.parse(init.body), input);
    return reply({ received: true }, 202);
  });
  await submitCaptainInterest(origin, input);
  assert.equal(network.mock.callCount(), 1);
});

test("public intake serializes the same field snapshot it validates", async t => {
  let reads = 0;
  const input = new Proxy({ ...candidate }, {
    getOwnPropertyDescriptor(target, key) {
      const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
      return key === "name" && ++reads > 1 ? { ...descriptor, value: "x".repeat(9000) } : descriptor;
    },
    get(target, key, receiver) {
      if (key === "name") assert.fail("admission re-read original input instead of its data descriptor");
      return Reflect.get(target, key, receiver);
    },
  });
  const network = t.mock.method(globalThis, "fetch", async (_url, init) => {
    assert.deepEqual(JSON.parse(init.body), candidate);
    return reply({ received: true }, 202);
  });
  await submitCaptainInterest(origin, input);
  assert.equal(reads, 1);
  assert.equal(network.mock.callCount(), 1);
});

test("interest identity and cursor preserve the last exact JSON integer", async t => {
  const max = Number.MAX_SAFE_INTEGER;
  const network = t.mock.method(globalThis, "fetch", async (url, init) => {
    if (init.method === "PATCH") {
      assert.equal(String(url), origin + "/v1/operators/captain-interest/" + max + "/contact");
      return reply({ ...record, id: max, contacted: true });
    }
    return reply({ items: [{ ...record, id: max }], nextCursor: String(max) });
  });
  assert.equal((await listOperatorCaptainInterest(origin, bearer, { limit: 1 })).nextCursor, String(max));
  assert.equal((await markOperatorCaptainInterestContacted(origin, bearer, max)).id, max);
  await assert.rejects(listOperatorCaptainInterest(origin, bearer, { before: max + 1 }), { code: "INVALID_REQUEST" });
  await assert.rejects(markOperatorCaptainInterestContacted(origin, bearer, max + 1), { code: "INVALID_REQUEST" });
  assert.equal(network.mock.callCount(), 2);
});

test("browser interest review binds both private operations to the admitted operator family", async t => {
  const identity = "http://identity.bthwani.localhost:3211", dsh = "http://dsh.bthwani.localhost:3212";
  const actorId = "operator-a", familyId = "12345678-1234-4234-8234-123456789abc";
  const session = {actorId, role:"operator",sessionExpiresAt:new Date(Date.now()+600000).toISOString()};
  const old = Object.getOwnPropertyDescriptor(globalThis,"location");
  Object.defineProperty(globalThis,"location",{configurable:true,value:{origin:"http://localhost:13000"}});
  t.after(()=>old?Object.defineProperty(globalThis,"location",old):Reflect.deleteProperty(globalThis,"location"));
  const {createBrowserCaptainInterest}=await import("./captain-interest.ts");
  const sdk=createBrowserCaptainInterest(identity,dsh,{...session,familyId});
  const grant=Buffer.alloc(68,7).toString("base64url"), signal=()=>AbortSignal.timeout(5000);
  let family=familyId,mode="ok",calls=0,op="listOperatorCaptainInterest";
  t.mock.method(globalThis,"fetch",async(url,init)=>{
    if(url===identity+"/v1/browser/sessions/current")return reply({enabled:true,renewalRequired:false,session,familyId:family});
    if(url===identity+"/v1/browser/sessions/owner-grant"){
      assert.equal(init.headers["X-Session-Context"],"operator:"+actorId+":"+familyId);
      assert.equal(init.headers["X-Bthwani-Owner-Operation"],op);
      if(mode==="deny")return reply({error:"FORBIDDEN"},403);
      return reply({grant,expiresAt:new Date(Date.now()+15000).toISOString()});
    }
    assert.equal(init.credentials,"omit");assert.equal(init.headers.Authorization,"Bearer "+grant);calls++;
    if(op==="listOperatorCaptainInterest"){
      assert.equal(url,dsh+"/v1/operators/captain-interest?limit=20&city=Sanaa");assert.equal(init.method,"GET");
      assert.equal(init.body,undefined);
      return reply({items:[record]});
    }
    assert.equal(url,dsh+"/v1/operators/captain-interest/13/contact");assert.equal(init.method,"PATCH");
    assert.deepEqual(JSON.parse(init.body),{contacted:true});
    if(mode==="replace")family="12345678-1234-4234-8234-123456789abd";
    if(mode==="lost")throw Error("lost reply");
    return reply({...record,contacted:true});
  });
  assert.deepEqual((await sdk.list(signal(),{city:"Sanaa"})).value,{items:[record]});
  op="markOperatorCaptainInterestContacted";
  assert.deepEqual((await sdk.contact(signal(),13)).value,{...record,contacted:true});
  mode="deny";await assert.rejects(sdk.contact(signal(),13),{status:403});assert.equal(calls,2);
  mode="lost";await assert.rejects(sdk.contact(signal(),13),{code:"OPERATION_RESULT_UNKNOWN"});
  mode="replace";await assert.rejects(sdk.contact(signal(),13),{code:"OPERATION_RESULT_UNKNOWN"});
  await assert.rejects(sdk.contact(signal(),13),{code:"SESSION_CONTEXT_CHANGED"});assert.equal(calls,4);
});

test("captain intake and filter refuse executable and non-own data before dispatch", async t => {
  const { isOperatorCaptainInterest } = await import("./captain-interest.ts");
  let evaluated=0;
  const network=t.mock.method(globalThis,"fetch",async()=>assert.fail("invalid request reached owner"));
  for(const bad of [Object.defineProperty({...candidate},"name",{enumerable:true,get(){evaluated++;return candidate.name;}}), Object.assign(Object.create({}),candidate), Object.defineProperty({...candidate},"hidden",{value:1}), {...candidate,[Symbol("private")]:true}]) {
    assert.equal(validCaptainInterest(bad),false);
    await assert.rejects(submitCaptainInterest(origin,bad),{code:"INVALID_REQUEST"});
  }
  assert.equal(isOperatorCaptainInterest(Object.defineProperty({...record},"contacted",{enumerable:true,get(){evaluated++;return false;}})),false);
  const filter=Object.defineProperty({},"city",{enumerable:true,get(){evaluated++;return "Sanaa";}});
  assert.equal(captainInterestFilterQuery(filter),null);
  await assert.rejects(listOperatorCaptainInterest(origin,bearer,filter),{code:"INVALID_REQUEST"});
  assert.equal(evaluated,0);
  assert.equal(network.mock.callCount(),0);
});

test("owner enum authority and exact filter limits cannot be widened by callers", async t => {
  for (const values of [captainVehicleTypes, captainPhoneTypes]) {
    assert.ok(Object.isFrozen(values));
    assert.throws(() => values.push("SYNTHETIC"), TypeError);
    assert.throws(() => { values[0] = "SYNTHETIC"; }, TypeError);
  }
  const network = t.mock.method(globalThis, "fetch", async () => assert.fail("unadmitted input dispatched"));
  for (const invalid of [{...candidate, vehicleType:"SYNTHETIC"}, {...candidate, phoneType:"SYNTHETIC"}]) {
    assert.equal(validCaptainInterest(invalid), false);
    assert.equal(isOperatorCaptainInterest({...record,...invalid}), false);
    await assert.rejects(submitCaptainInterest(origin,invalid), {code:"INVALID_REQUEST"});
  }
  for (const invalid of [{limit:null}, {limit:false}, {vehicle:"SYNTHETIC"}, {contacted:null}, {before:null}]) {
    assert.equal(captainInterestFilterQuery(invalid), null);
    await assert.rejects(listOperatorCaptainInterest(origin,bearer,invalid), {code:"INVALID_REQUEST"});
  }
  assert.equal(network.mock.callCount(), 0);
  assert.equal(captainInterestFilterQuery({limit:undefined}).toString(),"limit=20");
});

test("plate requirement matches the owner contract for every vehicle and answer", async t => {
  const { components: { schemas } } = YAML.parse(readFileSync(new URL("../contracts/openapi/paths/captain-interest.yaml", import.meta.url), "utf8"));
  const rule = schemas.CaptainInterestFieldRules.allOf[0];
  for (const name of ["CaptainInterestInput", "CaptainInterestRecord"]) {
    const schema = schemas[name];
    assert.deepEqual(schema.allOf, [{ $ref: "../dsh.openapi.yaml#/components/schemas/CaptainInterestFieldRules" }]);
    assert.deepEqual(schema.properties.vehicleType, { $ref: "../dsh.openapi.yaml#/components/schemas/CaptainInterestVehicleType" });
    assert.deepEqual(schemas.CaptainInterestVehicleType.enum, [...captainVehicleTypes]);
    assert.equal(schema.properties.plateRegistered.type, "boolean");
    assert.ok(schema.required.includes("vehicleType"));
  }
  assert.deepEqual(rule.if.required, ["vehicleType"]);
  assert.deepEqual(rule.then, { required: ["plateRegistered"] });
  assert.deepEqual(rule.else, { not: { required: ["plateRegistered"] } });
  const network = t.mock.method(globalThis, "fetch", async (_url, init) => {
    assert.equal(validCaptainInterest(JSON.parse(init.body)), true);
    return reply({ received: true }, 202);
  });
  let accepted = 0;
  for (const vehicleType of captainVehicleTypes) {
    const required = rule.if.properties.vehicleType.enum.includes(vehicleType);
    assert.equal(captainInterestRequiresPlate(vehicleType), required);
    for (const answer of [undefined, false, true, null, "true"]) {
      const input = { ...candidate, vehicleType };
      delete input.plateRegistered;
      if (answer !== undefined) input.plateRegistered = answer;
      const valid = required ? typeof answer === "boolean" : answer === undefined;
      assert.equal(validCaptainInterest(input), valid);
      assert.equal(isOperatorCaptainInterest({ ...input, id: record.id, contacted: record.contacted, createdAt: record.createdAt }), valid);
      if (valid) { await submitCaptainInterest(origin, input); accepted++; }
      else await assert.rejects(submitCaptainInterest(origin, input), { code: "INVALID_REQUEST" });
    }
  }
  assert.equal(accepted, 6);
  assert.equal(network.mock.callCount(), accepted);
});

test("interest contact text, experience and filter contracts match owner admission", () => {
  const { components: { schemas } } = YAML.parse(readFileSync(new URL("../contracts/openapi/paths/captain-interest.yaml", import.meta.url), "utf8"));
  const input = schemas.CaptainInterestInput.properties;
  const output = schemas.CaptainInterestRecord.properties;
  const text = schemas.CaptainInterestContactText;
  const ref = { $ref: "../dsh.openapi.yaml#/components/schemas/CaptainInterestContactText" };
  assert.equal(text.minLength, 1);
  assert.equal(text.type, "string");
  const experience = schemas.CaptainInterestFieldRules.allOf[1];
  assert.deepEqual(Object.keys(experience).sort(), ["if", "then"]);
  assert.deepEqual(experience.if, { properties: { experienced: { const: false } }, required: ["experienced"] });
  assert.deepEqual(experience.then, { properties: { experienceDetails: { const: "" } } });
  assert.deepEqual(input.experienceDetails.anyOf, [{ const: "" }, { ...ref, maxLength: 200 }]);
  assert.deepEqual(output.experienceDetails, { ...ref, maxLength: 200 });
  assert.deepEqual(input.phoneType, output.phoneType);
  assert.deepEqual(input.phoneType, { $ref: "../dsh.openapi.yaml#/components/schemas/CaptainInterestPhoneType" });
  assert.deepEqual(schemas.CaptainInterestPhoneType.enum, [...captainPhoneTypes]);
  const paths = YAML.parse(readFileSync(new URL("../contracts/openapi/paths/captain-interest.yaml", import.meta.url), "utf8")).paths;
  const filters = paths["/v1/operators/captain-interest"].get.parameters;
  assert.deepEqual(filters.find(p => p.name === "city").schema, { $ref: "../dsh.openapi.yaml#/components/schemas/CaptainInterestContactText", minLength: 2, maxLength: 80 });
  assert.deepEqual(filters.find(p => p.name === "vehicle").schema, { $ref: "../dsh.openapi.yaml#/components/schemas/CaptainInterestVehicleType" });
  const pattern = new RegExp(text.pattern, "u");
  for (const [field, min, max] of [["name", 4, 100], ["city", 2, 80], ["district", 2, 100]]) {
    assert.deepEqual(input[field], { ...ref, minLength: min, maxLength: max });
    assert.deepEqual(output[field], input[field]);
    for (const [value, valid] of [
      ["", false], ["a".repeat(min - 1), false], ["😀".repeat(min), true], ["😀".repeat(max), true], ["😀".repeat(max + 1), false],
      ["Test Captain", true], ["Test\u2028Captain", true], [" Test Captain", false], ["Test Captain\u00a0", false],
      ["Test\u0000Captain", false], ["Test\u0085Captain", false], ["Test\u200bCaptain", false], ["Test\ufeffCaptain", false],
    ]) {
      const count = Array.from(value).length;
      assert.equal(pattern.exec(value)?.[0] === value && count >= min && count <= max, valid, field + ": schema");
      assert.equal(validCaptainInterest({ ...candidate, [field]: value }), valid, field + ": input");
      assert.equal(isOperatorCaptainInterest({ ...record, [field]: value }), valid, field + ": record");
      if (field === "city") assert.equal(captainInterestFilterQuery({ city: value }) !== null, valid, "filter city");
    }
  }
  for (const experienced of [true, false]) {
    for (const [details, inputValid, recordValid] of [
      [undefined, true, true], ["", true, false], ["Detail", experienced, experienced],
      ["😀".repeat(200), experienced, experienced], ["😀".repeat(201), false, false],
      [" Detail", false, false], ["Detail\u200b", false, false], [null, false, false],
    ]) {
      const submission = { ...candidate, experienced };
      const row = { ...record, experienced };
      if (details !== undefined) {
        submission.experienceDetails = details;
        row.experienceDetails = details;
      }
      assert.equal(validCaptainInterest(submission), inputValid);
      assert.equal(isOperatorCaptainInterest(row), recordValid);
    }
  }
});
