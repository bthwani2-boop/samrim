import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import YAML from "yaml";
import {
  createBrowserStoreAvailability, DshPublicError, deriveStorePauseChange, getStoreOperationalAvailability, storePauseActive, updateStoreOperationalAvailability,
} from "./index.ts";

test("pause intent preserves exact owner expiry, refuses stale presentation and normalizes only admitted duration", () => {
  const now = Date.parse("2026-12-07T00:00:00Z");
  const precise = "2026-12-07T03:00:00.000001+03:00";
  assert.equal(storePauseActive(precise, now), true);
  assert.equal(storePauseActive(precise, now + 1), false);
  assert.equal(storePauseActive("2026-12-07T00:00:00Z", now), false);
  assert.equal(storePauseActive(undefined, now), false);
  for (const invalid of [NaN, Infinity, now + 0.5]) assert.equal(storePauseActive(undefined, invalid), null);
  assert.equal(storePauseActive("bad", now), null);
  assert.equal(deriveStorePauseChange(precise, true, "", now + 1), null);
  assert.equal(deriveStorePauseChange(precise, false, "1", now), null);
  assert.deepEqual(deriveStorePauseChange(precise, true, "", now), { pausedUntil: null });
  assert.deepEqual(deriveStorePauseChange(precise, true, "", now, "preserve"), { pausedUntil: precise });
  assert.deepEqual(deriveStorePauseChange(precise, false, "", now + 1, "preserve"), { pausedUntil: null });
  for (const minutes of ["1", "\u0661", "\u06f1"]) assert.deepEqual(deriveStorePauseChange(undefined, false, minutes, now), { pausedUntil: "2026-12-07T00:01:00.000Z" });
  for (const minutes of ["", "0", "-1", "1.5", "1\n", " 1", "1000000"]) assert.equal(deriveStorePauseChange(undefined, false, minutes, now), null);
  assert.equal(deriveStorePauseChange(undefined, false, "1", 8.64e15), null);
});

const base = "http://127.0.0.1:3202";
const storeId = "store-a";
const bearer = Buffer.alloc(32, 7).toString("base64url");
const availability = {
  storeId, timezone: "Asia/Aden",
  weekly: [{ weekday: 0, opens: 480, closes: 1020 }],
  preparationMinutes: 10, version: 1, actingActorId: "merchant-a", reason: "updated",
};
const updatedAvailability = { ...availability, version: 2 };
const change = {
  operationId: "stable-operation-001", expectedVersion: 1,
  weekly: [{ weekday: 0, opens: 480, closes: 1020 }],
  preparationMinutes: 10, reason: "updated",
};
function ownerJson(value) {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}
async function withFetch(fetcher, callback) {
  const previous = globalThis.fetch;
  globalThis.fetch = fetcher;
  try { return await callback(); } finally { globalThis.fetch = previous; }
}
function rejectsAs(operation, code) {
  return assert.rejects(operation, error =>
    error instanceof DshPublicError && error.code === code);
}

test("valid owner Store availability readback and PATCH remain supported", async () => {
  let requests = 0;
  await withFetch(async (_url, init) => {
    requests++;
    assert.match(init.headers.Authorization, /^Bearer /);
    if (init.method === "GET") return ownerJson(availability);
    assert.equal(init.method, "PATCH");
    assert.deepEqual(JSON.parse(init.body), change);
    return ownerJson({ availability: updatedAvailability, replay: false });
  }, async () => {
    assert.deepEqual(await getStoreOperationalAvailability(base, storeId, bearer), availability);
    assert.deepEqual(await updateStoreOperationalAvailability(base, storeId, bearer, change),
      { availability: updatedAvailability, replay: false });
  });
  assert.equal(requests, 2);
});

test("owner GET rejects undeclared private fields in Store availability and windows", async () => {
  for (const invalid of [
    { ...availability, internalStoreGrant: "secret-owner-value" },
    { ...availability, weekly: [{ ...availability.weekly[0], internalPolicy: true }] },
  ]) {
    await withFetch(async () => ownerJson(invalid), () =>
      rejectsAs(() => getStoreOperationalAvailability(base, storeId, bearer), "OWNER_RESPONSE_INVALID"));
  }
});

test("owner PATCH rejects undeclared success fields and private nested Store availability", async () => {
  for (const invalid of [
    { availability: updatedAvailability, replay: false, internalOwnerAudit: { actorToken: "private" } },
    { availability: { ...updatedAvailability, internalStoreGrant: "private" }, replay: false },
    { availability: { ...updatedAvailability, weekly: [{ ...availability.weekly[0], internalPolicy: true }] }, replay: false },
  ]) {
    await withFetch(async () => ownerJson(invalid), () =>
      rejectsAs(() => updateStoreOperationalAvailability(base, storeId, bearer, change),
        "OPERATION_RESULT_UNKNOWN"));
  }
});

test("client rejects unauthorized keys in outbound Store mutation before contacting DSH", async () => {
  let networkCalls = 0;
  await withFetch(async () => {
    networkCalls++;
    return ownerJson({ availability: updatedAvailability, replay: false });
  }, async () => {
    for (const invalid of [
      { ...change, overrideStoreGrant: true },
      { ...change, weekly: [{ ...change.weekly[0], overrideCityPolicy: true }] },
    ]) {
      await rejectsAs(() => updateStoreOperationalAvailability(base, storeId, bearer, invalid),
        "INVALID_OPERATIONAL_CHANGE");
    }
  });
  assert.equal(networkCalls, 0, "forged client mutation fields must not cross the SDK boundary");
});

test("Store availability wire limits match owner OpenAPI Unicode length and timestamp constraints", async () => {
  const unicodeReason = "😀".repeat(200);
  const validUnicode = { ...availability, reason: unicodeReason };
  await withFetch(async () => ownerJson(validUnicode), async () => {
    assert.equal((await getStoreOperationalAvailability(base, storeId, bearer)).reason, unicodeReason);
  });
  let requests = 0;
  await withFetch(async (_url, options) => {
    requests++;
    assert.equal(JSON.parse(options.body).reason, unicodeReason);
    return ownerJson({ availability: { ...validUnicode, version: 2 }, replay: false });
  }, async () => {
    const result = await updateStoreOperationalAvailability(
      base, storeId, bearer, { ...change, reason: unicodeReason },
    );
    assert.equal(result.availability.reason, unicodeReason);
  });
  assert.equal(requests, 1, "valid code-point length must not be rejected by UTF-16 length");

  for (const invalid of [
    { ...availability, timezone: "XY" },
    { ...availability, timezone: "A".repeat(65) },
    { ...availability, actingActorId: `actor-${"x".repeat(129)}` },
    { ...availability, reason: "x".repeat(301) },
    { ...availability, pausedUntil: "not-a-date" },
  ]) {
    await withFetch(async () => ownerJson(invalid), () =>
      rejectsAs(() => getStoreOperationalAvailability(base, storeId, bearer), "OWNER_RESPONSE_INVALID"));
  }
});

test("Store PATCH rejects date-time and reason violations before request", async () => {
  let requests = 0;
  await withFetch(async () => {
    requests++;
    return ownerJson({ availability: updatedAvailability, replay: false });
  }, async () => {
    for (const invalid of [
      { ...change, pausedUntil: 123 },
      { ...change, pausedUntil: "not-a-date" },
      { ...change, pausedUntil: "2026-11-20" },
      { ...change, reason: "x".repeat(301) },
    ]) {
      await rejectsAs(() => updateStoreOperationalAvailability(base, storeId, bearer, invalid),
        "INVALID_OPERATIONAL_CHANGE");
    }
    await updateStoreOperationalAvailability(base, storeId, bearer, {
      ...change, pausedUntil: null,
    });
  });
  assert.equal(requests, 1, "only the valid null-pause command may reach the owner");
});

test("Store PATCH cannot confirm an unchanged or unexpected owner version", async () => {
  let calls = 0;
  for (const version of [1, 3]) {
    await withFetch(async () => {
      calls++;
      return ownerJson({ availability: { ...updatedAvailability, version }, replay: true });
    }, () => rejectsAs(() => updateStoreOperationalAvailability(base, storeId, bearer, change),
      "OPERATION_RESULT_UNKNOWN"));
  }
  await withFetch(async () => {
    calls++;
    return ownerJson({ availability: updatedAvailability, replay: true });
  }, async () => {
    const result = await updateStoreOperationalAvailability(base, storeId, bearer, change);
    assert.equal(result.availability.version, change.expectedVersion + 1);
    assert.equal(result.replay, true);
  });
  assert.equal(calls, 3, "an ambiguous write result must not trigger an automatic duplicate PATCH");
});

test("Store PATCH owner transport stops oversized streamed confirmations without retrying an uncertain write", async () => {
  let writes = 0;
  let chunks = 0;
  let cancelled = false;
  await withFetch(async (_url, options) => {
    writes++;
    assert.equal(options.method, "PATCH");
    return new Response(new ReadableStream({
      pull(controller) {
        chunks++;
        if (chunks <= 100) controller.enqueue(new Uint8Array(4096).fill(65));
        else controller.close();
      },
      cancel() { cancelled = true; },
    }), { status: 200, headers: { "Cache-Control": "no-store", "Content-Type": "application/json" } });
  }, () => rejectsAs(() => updateStoreOperationalAvailability(
    base, storeId, bearer, change,
  ), "OPERATION_RESULT_UNKNOWN"));
  assert.equal(writes, 1, "ambiguous owner confirmation must not create another mutation");
  assert.ok(chunks < 100, "oversized private reply must be rejected while streaming");
  assert.equal(cancelled, true);
});

test("weekly window schema preserves weekday semantics and exact validation constraints", () => {
  const contract = YAML.parse(readFileSync(new URL("../contracts/openapi/dsh.openapi.yaml", import.meta.url), "utf8"));
  assert.deepEqual(contract.components.schemas.OperationalWeeklyWindow, {
    type: "object",
    additionalProperties: false,
    required: ["weekday", "opens", "closes"],
    properties: {
      weekday: { type: "integer", minimum: 0, maximum: 6, description: "0=Sunday, 6=Saturday in DSH city timezone" },
      opens: { type: "integer", minimum: 0, maximum: 1439 },
      closes: { type: "integer", minimum: 0, maximum: 1440 },
    },
  });
});

test("Store availability distinguishes unconfigured and explicitly closed schedules", async () => {
  for (const weekly of [null, []]) {
    const snapshot = { ...availability, weekly, preparationMinutes: 0,
      ...(weekly === null ? { actingActorId: "", reason: "" } : {}) };
    await withFetch(async () => ownerJson(snapshot), async () => {
      assert.deepEqual(await getStoreOperationalAvailability(base, storeId, bearer), snapshot);
    });
  }
});

test("Store availability binds owner readback and rejects invalid weekly window boundaries", async () => {
  for (const invalid of [
    null, [], { ...availability, storeId: "other-store" },
    { ...availability, timezone: "Local" },
    { ...availability, preparationMinutes: -1 },
    { ...availability, version: 0 },
    { ...availability, weekly: [{ weekday: 7, opens: 0, closes: 1440 }] },
    { ...availability, weekly: [{ weekday: 0, opens: 1440, closes: 1440 }] },
    { ...availability, weekly: [{ weekday: 0, opens: 0, closes: 1441 }] },
  ]) {
    await withFetch(async () => ownerJson(invalid), () =>
      rejectsAs(() => getStoreOperationalAvailability(base, storeId, bearer), "OWNER_RESPONSE_INVALID"));
  }
});

test("Store availability rejects malformed Store selectors and commands before dispatch", async () => {
  let calls = 0;
  await withFetch(async () => { calls++; throw new Error("unexpected dispatch"); }, async () => {
    await rejectsAs(() => getStoreOperationalAvailability(base, "store/other", bearer), "STORE_ID_INVALID");
    await rejectsAs(() => updateStoreOperationalAvailability(base, "store/other", bearer, change), "STORE_ID_INVALID");
    for (const invalid of [null, [], { ...change, operationId: "short" },
      { ...change, expectedVersion: 0 }, { ...change, preparationMinutes: -1 },
      { ...change, reason: " " }, { ...change, weekly: null }]) {
      await rejectsAs(() => updateStoreOperationalAvailability(base, storeId, bearer, invalid), "INVALID_OPERATIONAL_CHANGE");
    }
  });
  assert.equal(calls, 0);
});

test("Store command receipt binds replacement schedule, preparation, pause, reason and actor", async () => {
  for (const actual of [
    {...updatedAvailability, reason:"substituted"},
    {...updatedAvailability, weekly:[]},
    {...updatedAvailability, preparationMinutes:11},
    {...updatedAvailability, pausedUntil:"2099-01-01T00:00:00Z"},
    {...updatedAvailability, actingActorId:"another-actor"},
  ]) {
    await withFetch(async () => ownerJson({availability:actual,replay:true}), () =>
      rejectsAs(() => updateStoreOperationalAvailability(base,storeId,bearer,change,undefined,"merchant-a"),"OPERATION_RESULT_UNKNOWN"));
  }
});

test("Store command confirmation remains bound to original wire payload across mutation", async () => {
  const input = {...change,weekly:change.weekly.map(window=>({...window}))};
  await withFetch(async (_,options) => {
    assert.deepEqual(JSON.parse(options.body),change);
    input.reason="substituted";
    input.weekly[0].opens=481;
    return ownerJson({availability:{...updatedAvailability,reason:input.reason,weekly:input.weekly},replay:false});
  }, () => rejectsAs(() => updateStoreOperationalAvailability(base,storeId,bearer,input,undefined,"merchant-a"),"OPERATION_RESULT_UNKNOWN"));
});

test("Store command rejects inherited, sparse and custom serialized payloads before dispatch", async () => {
  let calls=0;
  const invalid=[
    Object.create(change),
    {...change,weekly:Array(1)},
    {...change,weekly:[Object.create(change.weekly[0])]},
    {...change,toJSON:()=>({...change,reason:"substituted"})},
    Object.defineProperty({...change},"reason",{enumerable:true,get(){return "updated";}}),
  ];
  await withFetch(async()=>{calls++;return ownerJson({availability:updatedAvailability,replay:false});}, async()=>{
    for(const input of invalid) await rejectsAs(()=>updateStoreOperationalAvailability(base,storeId,bearer,input),"INVALID_OPERATIONAL_CHANGE");
  });
  assert.equal(calls,0);
});

test("Store confirmation preserves the original command and accepts Go-normalized reason and nanoseconds", async () => {
  const input = {...change, reason:"\u0085updated\u0085", pausedUntil:"2026-12-31T03:00:00.123456789012+03:00", weekly:change.weekly.map(w=>({...w}))};
  await withFetch(async (_, options) => {
    assert.equal(JSON.parse(options.body).reason,"\u0085updated\u0085");
    input.weekly[0].opens=481;
    input.reason="substituted";
    return ownerJson({availability:{...updatedAvailability,pausedUntil:"2026-12-31T00:00:00.123456789Z"},replay:true});
  }, async () => {
    const result=await updateStoreOperationalAvailability(base,storeId,bearer,input,undefined,"merchant-a");
    assert.equal(result.replay,true);
    assert.equal(result.availability.reason,"updated");
  });
});

test("Store pause receipt must agree at nanosecond precision and a null pause must be cleared", async () => {
  const command={...change,pausedUntil:"2026-12-31T00:00:00.123456789Z"};
  for(const [input,actual] of [
    [command,{...updatedAvailability,pausedUntil:"2026-12-31T00:00:00.123456788Z"}],
    [command,updatedAvailability],
    [{...change,pausedUntil:null},{...updatedAvailability,pausedUntil:command.pausedUntil}],
  ]) {
    await withFetch(async()=>ownerJson({availability:actual,replay:false}),()=>rejectsAs(
      ()=>updateStoreOperationalAvailability(base,storeId,bearer,input),"OPERATION_RESULT_UNKNOWN"));
  }
});

test("Store readback uses the DSH owner Actor ID domain without rejecting the unconfigured sentinel", async () => {
  const validActors=["merchant-a","\u0639".repeat(64),"\ufeffactor","\ud83d\ude00".repeat(32)];
  for (const actingActorId of validActors) {
    await withFetch(async()=>ownerJson({...availability,actingActorId}),async()=>{
      assert.equal((await getStoreOperationalAvailability(base,storeId,bearer)).actingActorId,actingActorId);
    });
  }
  const initial={...availability,weekly:null,preparationMinutes:0,version:1,actingActorId:"",reason:""};
  await withFetch(async()=>ownerJson(initial),async()=>assert.deepEqual(await getStoreOperationalAvailability(base,storeId,bearer),initial));
  for(const actingActorId of ["", "merchant-a ", " actor", "\u0085actor", "a\u0000b", "\u0639".repeat(65), "\ud83d\ude00".repeat(33), 123, ["actor"]]){
    await withFetch(async()=>ownerJson({...availability,actingActorId}),()=>rejectsAs(
      ()=>getStoreOperationalAvailability(base,storeId,bearer),"OWNER_RESPONSE_INVALID"));
  }
  await withFetch(async()=>ownerJson({...initial,actingActorId:"merchant-a"}),()=>rejectsAs(
    ()=>getStoreOperationalAvailability(base,storeId,bearer),"OWNER_RESPONSE_INVALID"));
});

test("Store commands reject coerced selectors and invalid expected actors before dispatch", async () => {
  let calls=0;
  await withFetch(async()=>{calls++;return ownerJson({availability:updatedAvailability,replay:false});},async()=>{
    for(const selector of [123,true,["store-a"],null]){
      await rejectsAs(()=>getStoreOperationalAvailability(base,selector,bearer),"STORE_ID_INVALID");
      await rejectsAs(()=>updateStoreOperationalAvailability(base,selector,bearer,change),"STORE_ID_INVALID");
    }
    for(const actor of ["", "merchant-a ", "\u0639".repeat(65),123]){
      await rejectsAs(()=>updateStoreOperationalAvailability(base,storeId,bearer,change,undefined,actor),"INVALID_OPERATIONAL_CHANGE");
    }
  });
  assert.equal(calls,0);
});

test("Store receipt confirms the exact schedule regardless of canonical storage ordering", async () => {
  const weekly=[{weekday:5,opens:600,closes:900},{weekday:0,opens:480,closes:1020}];
  const command={...change,weekly};
  const actual={...updatedAvailability,weekly:[...weekly].reverse()};
  await withFetch(async(_, options)=>{
    assert.deepEqual(JSON.parse(options.body),command);
    return ownerJson({availability:actual,replay:false});
  },async()=>assert.deepEqual(await updateStoreOperationalAvailability(base,storeId,bearer,command),{availability:actual,replay:false}));
  await withFetch(async()=>ownerJson({availability:{...actual,weekly:[weekly[0],weekly[0]]},replay:false}),()=>rejectsAs(
    ()=>updateStoreOperationalAvailability(base,storeId,bearer,command),"OPERATION_RESULT_UNKNOWN"));
});

test("weekly schedules reject ambiguous intervals at every SDK boundary", async () => {
  const invalid = [
    [{weekday:0,opens:480,closes:480}],
    [{weekday:0,opens:480,closes:600},{weekday:0,opens:540,closes:660}],
    [{weekday:0,opens:480,closes:600},{weekday:0,opens:480,closes:600}],
    [{weekday:1,opens:1320,closes:120},{weekday:2,opens:60,closes:180}],
    [{weekday:6,opens:1380,closes:60},{weekday:0,opens:30,closes:120}],
  ];
  let writes = 0;
  for (const weekly of invalid) {
    await withFetch(async () => { writes++; return ownerJson({availability:{...updatedAvailability,weekly},replay:false}); },
      () => rejectsAs(() => updateStoreOperationalAvailability(base,storeId,bearer,{...change,weekly}),"INVALID_OPERATIONAL_CHANGE"));
    await withFetch(async () => ownerJson({...availability,weekly}),
      () => rejectsAs(() => getStoreOperationalAvailability(base,storeId,bearer),"OWNER_RESPONSE_INVALID"));
    await withFetch(async () => ownerJson({availability:{...updatedAvailability,weekly},replay:true}),
      () => rejectsAs(() => updateStoreOperationalAvailability(base,storeId,bearer,change),"OPERATION_RESULT_UNKNOWN"));
  }
  assert.equal(writes,0);
});

test("weekly intervals preserve overnight and adjacent boundaries, including week wrap", async () => {
  for (const weekly of [
    [],
    [{weekday:6,opens:1380,closes:60},{weekday:0,opens:60,closes:120}],
    [{weekday:6,opens:1380,closes:1440},{weekday:0,opens:0,closes:60}],
    [{weekday:1,opens:1320,closes:0},{weekday:2,opens:0,closes:60}],
    Array.from({length:7},(_,weekday)=>({weekday,opens:0,closes:1440})),
  ]) {
    await withFetch(async () => ownerJson({...availability,weekly}),
      async () => assert.deepEqual((await getStoreOperationalAvailability(base,storeId,bearer)).weekly,weekly));
    await withFetch(async (_url,options) => {
      assert.deepEqual(JSON.parse(options.body).weekly,weekly);
      return ownerJson({availability:{...updatedAvailability,weekly:[...weekly].reverse()},replay:false});
    }, async () => assert.deepEqual((await updateStoreOperationalAvailability(base,storeId,bearer,{...change,weekly})).availability.weekly,[...weekly].reverse()));
  }
});

test("operational version and preparation domains agree with owner contracts", async () => {
  const max=Number.MAX_SAFE_INTEGER;
  const schemas=YAML.parse(readFileSync(new URL("../contracts/openapi/dsh.openapi.yaml", import.meta.url), "utf8")).components.schemas;
  const accessSchemas = YAML.parse(readFileSync(new URL("../contracts/openapi/paths/store-access.yaml", import.meta.url), "utf8")).components.schemas;
  const policySchemas = YAML.parse(readFileSync(new URL("../contracts/openapi/paths/operational-policies.yaml", import.meta.url), "utf8")).components.schemas;
  assert.equal(schemas.OperationalAvailability.properties.version.maximum,max);
  assert.equal(accessSchemas.OperationalAvailabilityChange.properties.expectedVersion.maximum,max-1);
  assert.equal(policySchemas.CityStoreOperationalPolicy.properties.version.maximum,max);
  assert.equal(policySchemas.CityStoreOperationalPolicyChange.properties.expectedVersion.maximum,max-1);
  assert.equal(schemas.OperationalAvailability.properties.preparationMinutes.maximum,1440);
  assert.equal(accessSchemas.OperationalAvailabilityChange.properties.preparationMinutes.maximum,1440);
  const last={...change,expectedVersion:max-1,preparationMinutes:1440};
  const committed={...availability,version:max,preparationMinutes:1440};
  await withFetch(async()=>ownerJson({availability:committed,replay:true}),async()=>{
    assert.equal((await updateStoreOperationalAvailability(base,storeId,bearer,last)).availability.version,max);
  });
  await withFetch(async()=>ownerJson(committed),async()=>{
    assert.equal((await getStoreOperationalAvailability(base,storeId,bearer)).version,max);
  });
  let writes=0;
  await withFetch(async()=>{writes++;return ownerJson(committed);},async()=>{
    for(const invalid of [{...change,expectedVersion:max},{...change,expectedVersion:max+1},{...change,preparationMinutes:1441}]){
      await rejectsAs(()=>updateStoreOperationalAvailability(base,storeId,bearer,invalid),"INVALID_OPERATIONAL_CHANGE");
    }
  });
  assert.equal(writes,0);
  for(const invalid of [{...committed,version:max+1},{...committed,preparationMinutes:1441}]){
    await withFetch(async()=>ownerJson(invalid),()=>rejectsAs(()=>getStoreOperationalAvailability(base,storeId,bearer),"OWNER_RESPONSE_INVALID"));
  }
});

for (const role of ["merchant", "operator"]) test(role+" availability uses exact owner grants and rejects replaced-family receipts", async t => {
  const old=Object.getOwnPropertyDescriptor(globalThis,"location");
  Object.defineProperty(globalThis,"location",{configurable:true,value:{origin:role==="operator"?"http://localhost:13000":"http://merchant.bthwani.localhost:8082"}});
  t.after(()=>old?Object.defineProperty(globalThis,"location",old):Reflect.deleteProperty(globalThis,"location"));
  const identity="http://identity.bthwani.localhost:3211",dsh="http://dsh.bthwani.localhost:3212";
  const familyId="12345678-1234-4234-8234-123456789abc";
  const session={actorId:role+"-a",role,familyId,sessionExpiresAt:new Date(Date.now()+60000).toISOString()};
  const sdk=createBrowserStoreAvailability(identity,dsh,session);
  const grant=Buffer.alloc(68,7).toString("base64url"),signal=()=>new AbortController().signal;
  const projection={...availability,actingActorId:session.actorId};
  const result={availability:{...projection,version:2},replay:false};
  let current=familyId,operation="getStoreOperationalAvailability",mode="ok",calls=0;
  t.mock.method(globalThis,"fetch",async(url,init)=>{
    if(url===identity+"/v1/browser/sessions/current")return ownerJson({enabled:true,renewalRequired:false,session:{actorId:session.actorId,role,sessionExpiresAt:session.sessionExpiresAt},familyId:current});
    if(url===identity+"/v1/browser/sessions/owner-grant"){
      assert.equal(init.headers["X-Bthwani-Owner-Operation"],operation);
      assert.equal(init.headers["X-Session-Context"],role+":"+session.actorId+":"+familyId);
      if(mode==="deny")return Response.json({error:"FORBIDDEN"},{status:403,headers:{"Cache-Control":"no-store"}});
      return ownerJson({grant,expiresAt:new Date(Date.now()+15000).toISOString()});
    }
    assert.equal(url,dsh+"/v1/stores/"+storeId+"/availability");
    assert.equal(init.credentials,"omit");assert.equal(init.headers.Authorization,"Bearer "+grant);calls++;
    if(operation==="getStoreOperationalAvailability"){assert.equal(init.method,"GET");return ownerJson(projection);}
    assert.equal(init.method,"PATCH");assert.deepEqual(JSON.parse(init.body),change);
    if(mode==="lost")throw Error("lost acknowledgement");
    if(mode==="replace")current="12345678-1234-4234-8234-123456789abd";
    return ownerJson(result);
  });
  const observed = (await sdk.read(storeId,signal())).value;
  assert.deepEqual(observed,projection);
  assert.ok(Object.isFrozen(observed));
  assert.ok(Object.isFrozen(observed.weekly));
  operation="updateStoreOperationalAvailability";
  const confirmed = (await sdk.save(storeId,change,signal())).value;
  assert.deepEqual(confirmed,result);
  assert.ok(Object.isFrozen(confirmed));
  assert.ok(Object.isFrozen(confirmed.availability));
  assert.ok(Object.isFrozen(confirmed.availability.weekly[0]));
  mode="deny";await assert.rejects(sdk.save(storeId,change,signal()));assert.equal(calls,2);
  mode="lost";await rejectsAs(()=>sdk.save(storeId,change,signal()),"OPERATION_RESULT_UNKNOWN");
  mode="replace";await rejectsAs(()=>sdk.save(storeId,change,signal()),"OPERATION_RESULT_UNKNOWN");
  assert.equal(calls,4);
  await assert.rejects(sdk.save(storeId,change,signal()));assert.equal(calls,4);
});

test("owner availability reads and command receipts are detached immutable records", async () => {
  await withFetch(async (_url, init) => ownerJson(init.method === "GET" ? availability : { availability: updatedAvailability, replay: false }), async () => {
    const current = await getStoreOperationalAvailability(base, storeId, bearer);
    const result = await updateStoreOperationalAvailability(base, storeId, bearer, change);
    for (const record of [current, result.availability]) {
      assert.ok(Object.isFrozen(record));
      assert.ok(Object.isFrozen(record.weekly));
      assert.ok(Object.isFrozen(record.weekly[0]));
      assert.throws(() => { record.version = 99; }, TypeError);
      assert.throws(() => { record.weekly[0].opens = 0; }, TypeError);
      assert.throws(() => { record.weekly.push({weekday: 1, opens: 0, closes: 60}); }, TypeError);
    }
    assert.ok(Object.isFrozen(result));
    assert.throws(() => { result.replay = true; }, TypeError);
  });
});

test("one DSH weekly clock representation preserves every valid minute including closing midnight", async () => {
  const { formatStoreScheduleMinute, parseStoreScheduleMinute } = await import("./index.ts");
  assert.equal(typeof formatStoreScheduleMinute, "function");
  assert.equal(typeof parseStoreScheduleMinute, "function");
  for (let minute = 0; minute <= 1440; minute++) {
    const text = formatStoreScheduleMinute(minute);
    assert.match(text, /^\d{2}:\d{2}$/);
    assert.equal(parseStoreScheduleMinute(text, true), minute);
    assert.equal(parseStoreScheduleMinute(text, false), minute === 1440 ? null : minute);
  }
  assert.equal(formatStoreScheduleMinute(0), "00:00");
  assert.equal(formatStoreScheduleMinute(1439), "23:59");
  assert.equal(formatStoreScheduleMinute(1440), "24:00");
  assert.equal(parseStoreScheduleMinute("8:05", false), 485);
  for (const value of ["", "25:00", "24:01", "08:60", "08:5", "-1:00", "08:00\n"]) {
    assert.equal(parseStoreScheduleMinute(value, true), null);
  }
  for (const value of [-1, 1441, 1.5, NaN, Infinity]) {
    assert.throws(() => formatStoreScheduleMinute(value), RangeError);
  }
});
