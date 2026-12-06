import assert from "node:assert/strict";
import { test } from "node:test";
import { createBrowserOperatorPolicies, isOperatorStoreRegistrationPolicy, matchesOperatorStoreRegistrationChange } from "@bthwani/dsh";
import { readRegistrationHistory, readRegistrationOverview, readStoreRegistrationPolicy, reconcileRegistrationPolicy,
} from "../src/features/policies/store-registration-command.ts";
import { operatorOwnerOrigins } from "../src/features/session/operator-topology.ts";
import { mockDsh, session } from "./operator-browser-fixture.mjs";

const endpoint = operatorOwnerOrigins.dsh + "/v1/operators/cities/sanaa/store-registration-policy/MARKETPLACE";
const city = "sanaa", relation = "MARKETPLACE", actor = "operator-a";
const bound = session(actor);
const change = { operationId: "policy-test-001", expectedVersion: 0, enabled: true,
  termsVersion: "terms-v1", termsText: "Merchant consent", reason: "Reviewed admission policy" };
const policy = { cityId: city, relation, version: 1, enabled: true,
  termsVersion: change.termsVersion, termsText: change.termsText,
  changedByActor: actor, changeReason: change.reason, updatedAt: new Date().toISOString() };
const reply = (body, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

test("Operator policy parser refuses optimistic or cross-city data", () => {
  assert.equal(isOperatorStoreRegistrationPolicy(policy, city, relation), true);
  assert.equal(isOperatorStoreRegistrationPolicy({ ...policy, cityId: "other" }, city, relation), false);
  assert.equal(isOperatorStoreRegistrationPolicy({ ...policy, enabled: "true" }, city, relation), false);
  assert.equal(matchesOperatorStoreRegistrationChange(policy, change, actor), true);
  assert.equal(matchesOperatorStoreRegistrationChange({ ...policy, changedByActor: "other" }, change, actor), false);
});
test("Operator policy PATCH is confirmed only after DSH owner GET readback", async t => {
  const methods = [];
  mockDsh(t, bound, async (url, init) => {
    assert.equal(url, endpoint);
    methods.push(init.method);
    assert.equal(init.credentials, "omit");
    if (init.method === "PATCH") {
      assert.deepEqual(JSON.parse(init.body), change);
      return reply({ policy, replay: false });
    }
    return reply(policy);
  });
  assert.deepEqual(await reconcileRegistrationPolicy(city, relation, bound, change),
    { status: "confirmed", current: policy, replay: false, superseded: false });
  assert.deepEqual(methods, ["PATCH", "GET"]);
});
test("Operator policy refuses a success body for another actor without readback", async t => {
  const calls = mockDsh(t, bound, async () =>
    reply({ policy: { ...policy, changedByActor: "another-operator" }, replay: false }));
  assert.deepEqual(await reconcileRegistrationPolicy(city, relation, bound, change),
    { status: "unknown" });
  assert.equal(calls.mock.callCount(), 1);
});
test("Operator policy preserves original operation on unknown network outcome", async t => {
  const calls = mockDsh(t, bound, async () => { throw new Error("lost owner reply"); });
  assert.deepEqual(await reconcileRegistrationPolicy(city, relation, bound, change),
    { status: "unknown" });
  assert.equal(calls.mock.callCount(), 1);
});
test("Operator policy distinguishes conflict, revoked permission, and bad inputs", async t => {
  let status = 409;
  mockDsh(t, bound, async () => reply({ code: ({409:"OPERATIONAL_POLICY_VERSION_CONFLICT",401:"UNAUTHENTICATED",403:"STORE_OPERATION_FORBIDDEN",400:"INVALID_STORE_REGISTRATION"})[status] ?? "DSH_OWNER_UNAVAILABLE" }, status));
  for (const [next, expected] of [[409, "conflict"], [401, "denied"], [403, "denied"], [400, "rejected"], [503, "unknown"]]) {
    status = next;
    assert.deepEqual(await reconcileRegistrationPolicy(city, relation, bound, change),
      { status: expected });
  }
});
test("Operator policy GET requires current owner payload rather than local saved UI state", async t => {
  mockDsh(t, bound, async () => reply({ ...policy, relation: "DIRECT" }));
  await assert.rejects(readStoreRegistrationPolicy(city, relation, bound),
    /OWNER_RESPONSE_INVALID|owner response invalid/);
});
test("A stale DSH readback after confirmed PATCH remains uncertain", async t => {
  let writes = 0;
  mockDsh(t, bound, async (_url, init) => {
    if (init.method === "PATCH") {
      writes++;
      return reply({ policy, replay: true });
    }
    return reply({
      ...policy, version: 0, enabled: false,
      termsVersion: undefined, termsText: undefined, changedByActor: undefined,
      changeReason: undefined, updatedAt: undefined,
    });
  });
  assert.deepEqual(await reconcileRegistrationPolicy(city, relation, bound, change),
    { status: "unknown" });
  assert.equal(writes, 1);
});

test("initial registration policy command survives reload, scoped to its operator", async () => {
  const { registrationPolicyRecovery } =
    await import("../src/features/policies/store-registration-command.ts");
  const data = new Map();
  const storage = { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value), removeItem: key => data.delete(key) };
  const pending = { cityId: city, relation, change };
  registrationPolicyRecovery(actor).retain(storage, pending);
  assert.deepEqual(registrationPolicyRecovery(actor).read(storage), pending);
  assert.equal(registrationPolicyRecovery("operator-b").read(storage), null);
  assert.throws(() => registrationPolicyRecovery(actor).retain(storage, { ...pending, change: { ...change, operationId: "different-op-001" } }));
  registrationPolicyRecovery(actor).clear(storage, pending);
  assert.equal(registrationPolicyRecovery(actor).read(storage), null);
  registrationPolicyRecovery(actor).retain(storage, pending);
  const key = [...data.keys()][0];
  data.set(key, "{broken");
  assert.throws(() => registrationPolicyRecovery(actor).read(storage));
  assert.throws(() => registrationPolicyRecovery(actor).retain(storage, pending));
});


test("registration rejects invalid city relation and actor before dispatch", async t=>{
  const fetch=mockDsh(t,bound,()=>assert.fail("invalid scope dispatched"));
  for(const [city,relation,who] of [["../sanaa","MARKETPLACE",bound],["sanaa","OTHER",bound],["sanaa","DIRECT",session("")]]){
    await assert.rejects(readStoreRegistrationPolicy(city,relation,who),/scope/);
    assert.deepEqual(await reconcileRegistrationPolicy(city,relation,who,change),{status:"rejected"});
  }
  assert.equal(fetch.mock.callCount(),0);
});

test("registration history rejects integer overflow without contacting DSH", async t => {
  const { readRegistrationHistory } = await import("../src/features/policies/store-registration-command.ts");
  const fetch = mockDsh(t, bound, async () => reply({ entries: [] }));
  await assert.rejects(readRegistrationHistory(city, relation, bound, "9223372036854775808"), /scope/);
  assert.equal(fetch.mock.callCount(), 0);
});

test("registration mutation cannot confirm a noncanonical write envelope", async t => {
  const fetch = mockDsh(t, bound, async (_url, init) =>
    reply(init.method === "PATCH" ? { policy, replay: false, extra: "unexpected" } : policy));
  assert.deepEqual(await reconcileRegistrationPolicy(city, relation, bound, change), { status: "unknown" });
  assert.equal(fetch.mock.callCount(), 1);
});

test("registration command refuses oversized or non-JSON successful response", async t => {
  const fetch = mockDsh(t, bound, async () =>
    new Response(JSON.stringify(policy) + " ".repeat(65536), { headers: { "Cache-Control": "no-store", "Content-Type": "application/json" } }));
  await assert.rejects(readStoreRegistrationPolicy(city, relation, bound), /OPERATION_RESULT_UNKNOWN|OWNER_RESPONSE_INVALID|OWNER_NETWORK_UNAVAILABLE|AbortError|aborted|response invalid/);
  fetch.mock.mockImplementation(async () => new Response(JSON.stringify(policy), { headers: { "Cache-Control": "no-store", "Content-Type": "text/plain" } }));
  await assert.rejects(readStoreRegistrationPolicy(city, relation, bound), /OPERATION_RESULT_UNKNOWN|OWNER_RESPONSE_INVALID|OWNER_NETWORK_UNAVAILABLE|AbortError|aborted|response invalid/);
});


test("scope admission validates real actor and city values without coercion", async t => {
  const fetch = mockDsh(t, bound, async () => reply(policy));
  for (const invalid of [123, "", " actor", "x".repeat(129), "actor\nname", "\ud800"]) {
    await assert.rejects(readStoreRegistrationPolicy(city, relation, session(invalid)), /scope/);
  }
  for (const [invalidCity, invalidRelation] of [[123, relation], ["../sanaa", relation], [city, "OTHER"]]) {
    await assert.rejects(readStoreRegistrationPolicy(invalidCity, invalidRelation, actor), /scope/);
  }
  assert.deepEqual(await reconcileRegistrationPolicy(city, relation, bound, { ...change, reason: "" }), { status: "rejected" });
  assert.equal(fetch.mock.callCount(), 0);
});

test("response admission cancels rejected body and handles an unavailable reader", async t => {
  let canceled = 0;
  const stream = new ReadableStream({ cancel() { canceled++; throw new Error("cancel failed"); } });
  let response = new Response(stream, { headers: { "Cache-Control": "no-store", "Content-Type": "application/json", "Content-Length": "65537" } });
  mockDsh(t, bound, async () => response);
  await assert.rejects(readStoreRegistrationPolicy(city, relation, bound), /OPERATION_RESULT_UNKNOWN|OWNER_RESPONSE_INVALID|OWNER_NETWORK_UNAVAILABLE|AbortError|aborted|response invalid/);
  assert.equal(canceled, 1);
  response = new Response(null, { headers: { "Cache-Control": "no-store", "Content-Type": "application/json" } });
  await assert.rejects(readStoreRegistrationPolicy(city, relation, bound), /OPERATION_RESULT_UNKNOWN|OWNER_RESPONSE_INVALID|OWNER_NETWORK_UNAVAILABLE|AbortError|aborted|response invalid/);
  response = reply(policy);
  const reader = response.body.getReader();
  await assert.rejects(readStoreRegistrationPolicy(city, relation, bound), /OPERATION_RESULT_UNKNOWN|OWNER_RESPONSE_INVALID|OWNER_NETWORK_UNAVAILABLE|AbortError|aborted|response invalid/);
  reader.releaseLock();
  response = new Response("{", { headers: { "Cache-Control": "no-store", "Content-Type": "application/json", "Content-Length": "invalid" } });
  await assert.rejects(readStoreRegistrationPolicy(city, relation, bound), /OPERATION_RESULT_UNKNOWN|OWNER_RESPONSE_INVALID|OWNER_NETWORK_UNAVAILABLE|AbortError|aborted|response invalid/);
  response = new Response(Uint8Array.of(0xff), { headers: { "Cache-Control": "no-store", "Content-Type": "application/json" } });
  await assert.rejects(readStoreRegistrationPolicy(city, relation, bound), /OPERATION_RESULT_UNKNOWN|OWNER_RESPONSE_INVALID|OWNER_NETWORK_UNAVAILABLE|AbortError|aborted|response invalid/);
  assert.equal(response.body.locked, false);
});

test("audit accepts exclusive int64 cursor and rejects malformed page", async t => {
  const { readRegistrationHistory } = await import("../src/features/policies/store-registration-command.ts");
  const entries = [{ version: 1, enabled: true, termsVersion: "terms-v1", changedByActor: actor, changeReason: "Reviewed", updatedAt: policy.updatedAt }];
  let body = { cityId: city, relation, entries };
  mockDsh(t, bound, async () => reply(body));
  assert.deepEqual(await readRegistrationHistory(city, relation, bound, "9223372036854775807"), body);
  for (const invalid of [{ entries }, { cityId: "aden", relation, entries }, { cityId: city, relation: relation === "DIRECT" ? "MARKETPLACE" : "DIRECT", entries }]) {
    body = invalid;
    await assert.rejects(readRegistrationHistory(city, relation, bound), /OWNER_RESPONSE_INVALID|audit owner response invalid/);
  }
  body = { cityId: city, relation, entries: [null] };
  await assert.rejects(readRegistrationHistory(city, relation, bound), /OWNER_RESPONSE_INVALID|audit owner response invalid/);
});

test("recovery refuses invalid or mismatched pending data and retains the original command", async () => {
  const { registrationPolicyRecovery } = await import("../src/features/policies/store-registration-command.ts");
  const data = new Map();
  const storage = { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value), removeItem: key => data.delete(key) };
  const pending = { cityId: city, relation, change };
  assert.throws(() => registrationPolicyRecovery(actor).clear(storage, pending));
  assert.throws(() => registrationPolicyRecovery(actor).retain(storage, { ...pending, relation: "OTHER" }));
  registrationPolicyRecovery(actor).retain(storage, pending);
  registrationPolicyRecovery(actor).retain(storage, pending);
  for (const different of [{ ...pending, cityId: "aden" }, { ...pending, relation: "DIRECT" }, ...Object.keys(change).map(key => ({ ...pending, change: { ...change, [key]: key === "enabled" ? false : key === "expectedVersion" ? 1 : "different-value" } }))]) {
    assert.throws(() => registrationPolicyRecovery(actor).clear(storage, different));
  }
  assert.deepEqual(registrationPolicyRecovery(actor).read(storage), pending);
  data.set([...data.keys()][0], JSON.stringify({ ...pending, extra: true }));
  assert.throws(() => registrationPolicyRecovery(actor).read(storage), /Invalid pending/);
});

test("mutation cannot confirm unexpected response status or malformed envelope", async t => {
  let response = reply({ policy, replay: true }, 201);
  mockDsh(t, bound, async () => response);
  assert.deepEqual(await reconcileRegistrationPolicy(city, relation, bound, change), { status: "unknown" });
  for (const body of [null, [], { policy, replay: "yes" }, { policy: null, replay: true }]) {
    response = reply(body);
    assert.deepEqual(await reconcileRegistrationPolicy(city, relation, bound, change), { status: "unknown" });
  }
});

test("browser confirms the same Go-normalized policy receipt as the owner SDK", async t => {
  const requested = { ...change, termsText: "\u0085\uFEFFterms\u0085", reason: "\u0085Reviewed\u0085" };
  const committed = { ...policy, termsText: "\uFEFFterms", changeReason: "Reviewed" };
  assert.equal(matchesOperatorStoreRegistrationChange(committed, requested, actor), true);
  const calls = mockDsh(t, bound, async (_url, init) => {
    if (init.method === "PATCH") {
      assert.deepEqual(JSON.parse(init.body), requested);
      return reply({ policy: committed, replay: true });
    }
    return reply(committed);
  });
  assert.deepEqual(await reconcileRegistrationPolicy(city, relation, bound, requested),
    { status: "confirmed", current: committed, replay: true, superseded: false });
  assert.equal(calls.mock.callCount(), 2);
});

test("registration refuses cached success or unproven definitive refusal",async t=>{
  let response=Response.json(policy);
  mockDsh(t, bound, async()=>response);
  await assert.rejects(readStoreRegistrationPolicy(city,relation,bound),/OPERATION_RESULT_UNKNOWN|OWNER_RESPONSE_INVALID|OWNER_NETWORK_UNAVAILABLE|AbortError|aborted|response invalid/);
  response=Response.json({code:"OPERATIONAL_POLICY_VERSION_CONFLICT"},{status:409});
  assert.deepEqual(await reconcileRegistrationPolicy(city,relation,bound,change),{status:"unknown"});
  response=Response.json({code:"OPERATIONAL_POLICY_VERSION_CONFLICT",extra:true},{status:409,headers:{"Cache-Control":"no-store"}});
  assert.deepEqual(await reconcileRegistrationPolicy(city,relation,bound,change),{status:"unknown"});
});
test("registration receipt cannot confirm a command with a different immutable audit timestamp",async t=>{
  mockDsh(t, bound, async(_url,init)=>Response.json(init.method==="PATCH"?{policy,replay:true}:{...policy,updatedAt:"2026-11-19T00:00:00Z"},{headers:{"Cache-Control":"no-store"}}));
  assert.deepEqual(await reconcileRegistrationPolicy(city,relation,bound,change),{status:"unknown"});
});

test("one policy transport rejects malformed scope, nonprivate and oversized failures",async t=>{
  const {policyLifetime}=await import("../src/features/policies/policy-reconciliation.ts");
  let response=reply(policy);
  const calls=mockDsh(t, bound, async()=>response);
  for(const [badCity,badRelation] of [["a/b","DIRECT"],["a".repeat(65),"DIRECT"],["sanaa","OTHER"]]){
    await assert.rejects(async()=>createBrowserOperatorPolicies(operatorOwnerOrigins.identity, operatorOwnerOrigins.dsh, bound).registration(badCity,badRelation,policyLifetime()),{status:400})
  }
  assert.equal(calls.mock.callCount(),0);
  for(const [status,code] of [[400,"INVALID_STORE_REGISTRATION"],[401,"UNAUTHENTICATED"],[403,"STORE_OPERATION_FORBIDDEN"],[409,"OPERATIONAL_POLICY_VERSION_CONFLICT"]]){
    response=reply({code},status);
    await assert.rejects(()=>createBrowserOperatorPolicies(operatorOwnerOrigins.identity, operatorOwnerOrigins.dsh, bound).replaceRegistration(city,relation,change,policyLifetime()),{status,code});
  }
  for(const bad of [reply(null,409),reply({code:"WRONG"},409),reply({code:"OPERATIONAL_POLICY_VERSION_CONFLICT",extra:true},409),
    reply({code:"OPERATIONAL_POLICY_VERSION_CONFLICT",text:"x".repeat(4096)},409),Response.json({code:"STORE_OPERATION_FORBIDDEN"},{status:403}),
    reply({code:"DSH_OWNER_UNAVAILABLE"},503),reply(policy,201)]){
    response=bad;
    await assert.rejects(createBrowserOperatorPolicies(operatorOwnerOrigins.identity, operatorOwnerOrigins.dsh, bound).replaceRegistration(city,relation,change,policyLifetime()),/OPERATION_RESULT_UNKNOWN|OWNER_RESPONSE_INVALID|OWNER_NETWORK_UNAVAILABLE|AbortError|aborted|response invalid/);
  }
});
test("policy transport cancels a stalled body and refuses late or pre-abandoned responses",async t=>{
  const {policyLifetime}=await import("../src/features/policies/policy-reconciliation.ts");
  const pre=new AbortController();pre.abort();
  let cancelled=0;
  let resolveFetch;
  const calls=mockDsh(t, bound, ()=>new Promise(resolve=>{resolveFetch=resolve}));
  await assert.rejects(createBrowserOperatorPolicies(operatorOwnerOrigins.identity, operatorOwnerOrigins.dsh, bound).registration(city,relation,policyLifetime(pre.signal)),/OPERATION_RESULT_UNKNOWN|OWNER_RESPONSE_INVALID|OWNER_NETWORK_UNAVAILABLE|AbortError|aborted|response invalid/);
  assert.equal(calls.mock.callCount(),0);
  const late=new AbortController();
  const lateReply=createBrowserOperatorPolicies(operatorOwnerOrigins.identity, operatorOwnerOrigins.dsh, bound).registration(city,relation,policyLifetime(late.signal));
  while(!resolveFetch) await new Promise(resolve=>setImmediate(resolve));
  late.abort();
  await assert.rejects(lateReply,/OPERATION_RESULT_UNKNOWN|OWNER_RESPONSE_INVALID|OWNER_NETWORK_UNAVAILABLE|AbortError|aborted|response invalid/);
  resolveFetch(new Response(new ReadableStream({cancel(){cancelled++;}}),{
    headers:{"Content-Type":"application/json","Cache-Control":"no-store"},
  }));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(cancelled,1);
  const body=new ReadableStream({cancel(){cancelled++;}});
  calls.mock.mockImplementation(async()=>new Response(body,{headers:{"Content-Type":"application/json","Cache-Control":"no-store"}}));
  const interrupted=new AbortController();
  const read=createBrowserOperatorPolicies(operatorOwnerOrigins.identity, operatorOwnerOrigins.dsh, bound).registration(city,relation,policyLifetime(interrupted.signal));
  while(!body.locked) await new Promise(resolve=>setImmediate(resolve));
  assert.equal(body.locked,true);
  interrupted.abort();
  await assert.rejects(read,/OPERATION_RESULT_UNKNOWN|OWNER_RESPONSE_INVALID|OWNER_NETWORK_UNAVAILABLE|AbortError|aborted|response invalid/);
  assert.equal(cancelled,2);assert.equal(body.locked,false);
});
test("registration reconciles immutable submitted snapshot even when caller mutates during fetch",async t=>{
  const input={...change};
  mockDsh(t, bound, async(_url,init)=>{
    if(init.method==="PATCH"){
      assert.deepEqual(JSON.parse(init.body),change);
      input.reason="different";
      return reply({policy,replay:false});
    }
    return reply(policy);
  });
  assert.deepEqual(await reconcileRegistrationPolicy(city,relation,bound,input),
    {status:"confirmed",current:policy,replay:false,superseded:false});
});

test("the shared policy deadline bounds even a fetch that ignores abort",async t=>{
  const {policyLifetime}=await import("../src/features/policies/policy-reconciliation.ts");
  t.mock.timers.enable({apis:["setTimeout"]});
  let signal;
  mockDsh(t, bound, (_url,init)=>{signal=init.signal;return new Promise(()=>{});});
  const pending=createBrowserOperatorPolicies(operatorOwnerOrigins.identity, operatorOwnerOrigins.dsh, bound).registration(city,relation,policyLifetime());
  const refused=assert.rejects(pending,/OPERATION_RESULT_UNKNOWN|OWNER_RESPONSE_INVALID|OWNER_NETWORK_UNAVAILABLE|AbortError|aborted|response invalid/);
  while(!signal) await new Promise(resolve=>setImmediate(resolve));
  t.mock.timers.tick(10000);
  await refused;
  assert.equal(signal.aborted,true);
});

test("policy overview reports independent DSH relation reads and no implicit admission", async t => {
  const seen = [];
  mockDsh(t, bound, async (url, init) => {
    seen.push(url);
    assert.equal(init.method, "GET");
    assert.equal(init.credentials, "omit");
    if (url.endsWith("/DIRECT")) {
      return reply({ cityId: "sanaa", relation: "DIRECT", version: 0, enabled: false });
    }
    return reply({
      cityId: "sanaa", relation: "MARKETPLACE", version: 1, enabled: true,
      termsVersion: "terms-market-1", termsText: "Approved registration only",
      changedByActor: "operator-1", changeReason: "Reviewed synthetic policy",
      updatedAt: "2026-11-23T00:00:00Z",
    });
  });
  const overview = await readRegistrationOverview("sanaa", bound);
  assert.deepEqual(seen.sort(), [
    operatorOwnerOrigins.dsh + "/v1/operators/cities/sanaa/store-registration-policy/DIRECT",
    endpoint,
  ]);
  assert.equal(overview.DIRECT.status, "current");
  assert.equal(overview.DIRECT.policy.version, 0);
  assert.equal(overview.DIRECT.policy.enabled, false);
  assert.equal(overview.MARKETPLACE.status, "current");
  assert.equal(overview.MARKETPLACE.policy.enabled, true);
});

test("policy overview never labels an owner-read failure as closed registration", async t => {
  const fetch = mockDsh(t, bound, async url => url.endsWith("/DIRECT")
    ? reply({ cityId: "sanaa", relation: "DIRECT", version: 0, enabled: false })
    : reply({ code: "IDENTITY_OWNER_UNAVAILABLE" }, 503));
  const overview = await readRegistrationOverview("sanaa", bound);
  assert.deepEqual(overview.MARKETPLACE, { status: "unavailable" });
  assert.equal(overview.DIRECT.status, "current");
  assert.equal(fetch.mock.callCount(), 2);
  await assert.rejects(readRegistrationOverview("../other", bound), /Invalid DSH city/);
  assert.equal(fetch.mock.callCount(), 2, "invalid city must never reach DSH");
});

test("Operator policy audit pages bind the request to current city and relation", async t => {
  const entries = [
    { version: 2, enabled: false, termsVersion: "merchant-terms-v1",
      changedByActor: "operator-1", changeReason: "Closed new onboarding",
      updatedAt: "2026-11-23T09:00:00Z" },
    { version: 1, enabled: true, termsVersion: "merchant-terms-v1",
      changedByActor: "operator-1", changeReason: "Opened new onboarding",
      updatedAt: "2026-11-23T07:00:00Z" },
  ];
  const fetch = mockDsh(t, bound, async (url, init) => {
    assert.equal(url, endpoint + "/history?limit=10");
    assert.equal(init.method, "GET");
    assert.equal(init.credentials, "omit");
    return reply({ cityId: "sanaa", relation: "MARKETPLACE", entries });
  });
  assert.deepEqual(await readRegistrationHistory(
    "sanaa", "MARKETPLACE", bound,
  ), { cityId: "sanaa", relation: "MARKETPLACE", entries });
  assert.equal(fetch.mock.callCount(), 1);
});

test("Operator policy audit reader refuses bad cursors, mismatched pages and denied access", async t => {
  const endpoint = operatorOwnerOrigins.dsh + "/v1/operators/cities/sanaa/store-registration-policy/DIRECT";
  const fetch = mockDsh(t, bound, async url => {
    assert.equal(url, `${endpoint}/history?limit=10&beforeVersion=2`);
    return reply({ cityId: "sanaa", relation: "DIRECT", entries: [{
      version: 2, enabled: true, termsVersion: "merchant-terms-v1",
      changedByActor: "operator-1", changeReason: "Invalid non-descending cursor",
      updatedAt: "2026-11-23T00:00:00Z",
    }] });
  });
  for (const cursor of ["../2", "0", "01", "2\n", "9223372036854775808", "1e2", 2]) {
    await assert.rejects(readRegistrationHistory("sanaa", "DIRECT", bound, cursor), /Invalid DSH history scope/);
  }
  assert.equal(fetch.mock.callCount(), 0);
  await assert.rejects(readRegistrationHistory("sanaa", "DIRECT", bound, "2"),
    /OWNER_RESPONSE_INVALID|cursor mismatch/);
  assert.equal(fetch.mock.callCount(), 1);
  fetch.mock.mockImplementation(async () => reply({ code: "STORE_OPERATION_FORBIDDEN" }, 403));
  await assert.rejects(readRegistrationHistory("sanaa", "DIRECT", bound),
    /STORE_OPERATION_FORBIDDEN/);
});

test("browser and storage reject accessor and hidden commands before execution", async t => {
  const { registrationPolicyRecovery }=await import("../src/features/policies/store-registration-command.ts");
  let evaluated=0;
  const getter={...change};
  Object.defineProperty(getter,"reason",{enumerable:true,get(){evaluated++;return change.reason;}});
  const hidden={...change};
  Object.defineProperty(hidden,"extra",{value:1});
  const calls=mockDsh(t, bound, async()=>assert.fail("invalid command dispatched"));
  const data=new Map();
  const storage={getItem:key=>data.get(key)??null,setItem:(key,value)=>data.set(key,value),removeItem:key=>data.delete(key)};
  for(const input of [Object.create(change),getter,hidden,{...change,[Symbol("extra")]:true}]){
    assert.deepEqual(await reconcileRegistrationPolicy(city,relation,bound,input),{status:"rejected"});
    assert.throws(()=>registrationPolicyRecovery(actor).retain(storage, {cityId:city,relation,change:input}));
  }
  assert.throws(()=>registrationPolicyRecovery(actor).retain(storage, Object.create({cityId:city,relation,change})));
  assert.equal(evaluated,0);
  assert.equal(calls.mock.callCount(),0);
  assert.equal(registrationPolicyRecovery(actor).read(storage),null);
});
test("recovery persists and clears only the captured command despite synchronous storage callbacks",async()=>{
  const { registrationPolicyRecovery }=await import("../src/features/policies/store-registration-command.ts");
  const data=new Map();
  const input={...change};
  const pending={cityId:city,relation,change:input};
  const storage={
    getItem:key=>{input.reason="Altered during storage read";return data.get(key)??null;},
    setItem:(key,value)=>data.set(key,value),removeItem:key=>data.delete(key),
  };
  registrationPolicyRecovery(actor).retain(storage, pending);
  const stored=registrationPolicyRecovery(actor).read(storage);
  assert.deepEqual(stored,{cityId:city,relation,change});
  assert.equal(Object.isFrozen(stored),true);
  assert.equal(Object.isFrozen(stored.change),true);
  assert.throws(()=>registrationPolicyRecovery(actor).clear(storage, pending),/PENDING_COMMAND_CHANGED/);
  assert.deepEqual(registrationPolicyRecovery(actor).read(storage),stored);
  input.reason=change.reason;
  registrationPolicyRecovery(actor).clear(storage, pending);
  assert.equal(registrationPolicyRecovery(actor).read(storage),null);
});

test("policy owner admits only unambiguous private response documents", async t => {
  const {policyLifetime} = await import("../src/features/policies/policy-reconciliation.ts");
  const cases = [
    ['{"code":"OPERATIONAL_POLICY_VERSION_CONFLICT"}', 409, {}, true],
    ['{"code":"UNRELATED","code":"OPERATIONAL_POLICY_VERSION_CONFLICT"}', 409, {}, false],
    [String.raw`{"c\u006fde":"UNRELATED","code":"OPERATIONAL_POLICY_VERSION_CONFLICT"}`, 409, {}, false],
    ['{"code":"OPERATIONAL_POLICY_VERSION_CONFLICT"}', 409, { "Content-Length": "1" }, false],
    ['{"version":1,"version":2}', 200, {}, false],
    ['{"version":9007199254740990.9}', 200, {}, false],
    [JSON.stringify(policy), 200, {}, true],
  ];
  let response;
  mockDsh(t, bound, async () => response);
  for (const [body, status, extra, valid] of cases) {
    response = new Response(body, { status, headers: {
      "Cache-Control": "no-store", "Content-Type": "application/json", ...extra,
    } });
    const execute = () => status === 409 ? createBrowserOperatorPolicies(operatorOwnerOrigins.identity, operatorOwnerOrigins.dsh, bound).replaceRegistration(city,relation,change,policyLifetime()) : createBrowserOperatorPolicies(operatorOwnerOrigins.identity, operatorOwnerOrigins.dsh, bound).registration(city,relation,policyLifetime());
    if (valid && status === 409) await assert.rejects(execute,{status:409,code:"OPERATIONAL_POLICY_VERSION_CONFLICT"});
    else if (valid) assert.deepEqual((await execute()).value, policy);
    else await assert.rejects(execute(), /OPERATION_RESULT_UNKNOWN|OWNER_RESPONSE_INVALID|OWNER_NETWORK_UNAVAILABLE|AbortError|aborted|response invalid/, body);
    assert.equal(response.body.locked, false);
  }
});

test("policy presentation consumes definitive SDK failures without reinterpreting Identity conflicts",async()=>{
  const {storeCommandRefusal}=await import("../src/features/command-recovery/store-command-refusal.ts");
  const {DshPublicError}=await import("@bthwani/dsh");
  const {IdentityClientError}=await import("@bthwani/identity");
  const signal=new AbortController().signal;
  for(const [status,code,expected] of [
    [400,"INVALID_OPERATIONAL_CHANGE","rejected"], [400,"INVALID_STORE_REGISTRATION","rejected"],
    [401,"UNAUTHENTICATED","denied"], [403,"STORE_OPERATION_FORBIDDEN","denied"],
    [409,"OPERATIONAL_POLICY_VERSION_CONFLICT","conflict"], [409,"STORE_REGISTRATION_POLICY_CHANGED","conflict"],
    [409,"IDEMPOTENCY_KEY_REUSED","unknown"], [409,"OTHER","unknown"], [400,"OTHER","unknown"],
    [503,"OPERATION_RESULT_UNKNOWN","unknown"],
  ]){
    assert.equal(storeCommandRefusal(new DshPublicError(status,code),signal),expected);
  }
  assert.equal(storeCommandRefusal(new IdentityClientError(409,"SESSION_CONTEXT_CHANGED"),signal),"unknown");
  assert.equal(storeCommandRefusal(new IdentityClientError(401,"UNAUTHORIZED"),signal),"denied");
  assert.equal(storeCommandRefusal({status:409},signal),"unknown");
  const cancelled=new AbortController();cancelled.abort();
  assert.equal(storeCommandRefusal(new DshPublicError(409,"OPERATIONAL_POLICY_VERSION_CONFLICT"),cancelled.signal),"unknown");
});

test("registration recovery normalizes invalid record admission through the shared JSON owner",async()=>{
  const {registrationPolicyRecovery}=await import("../src/features/policies/store-registration-command.ts");
  const recovery=registrationPolicyRecovery(actor);let raw=null;
  const storage={getItem:()=>raw,setItem:(_key,value)=>{raw=value},removeItem:()=>{raw=null}};
  const pending={cityId:city,relation,change};
  const hidden={...pending};Object.defineProperty(hidden,"extra",{value:true});
  for(const invalid of [hidden,Object.create(pending),{...pending,[Symbol("extra")]:true},new Proxy({}, {ownKeys(){throw Error("foreign descriptor failure")}})]){
    assert.throws(()=>recovery.retain(storage,invalid),{message:"Invalid pending registration policy"});
    assert.equal(raw,null);
  }
  assert.deepEqual(recovery.retain(storage,Object.assign(Object.create(null),pending)),pending);
});


test("shared policy settlement distinguishes write refusal from readback denial and abort", async () => {
  const { reconcilePolicyReceipt } = await import("../src/features/policies/policy-reconciliation.ts");
  const { DshPublicError } = await import("@bthwani/dsh");
  const committed = {version: 7, reason: "exact"};
  const receipt = {policy: committed, replay: true};
  const signal = new AbortController().signal;
  const fail = async () => { throw new DshPublicError(403, "STORE_OPERATION_FORBIDDEN"); };
  assert.deepEqual(await reconcilePolicyReceipt(signal, fail, async () => assert.fail("read after refusal")), {status:"denied"});
  assert.deepEqual(await reconcilePolicyReceipt(signal, async () => receipt, fail), {status:"unknown",readDenied:true});
  for (const read of [null, {version:6}, {version:7,reason:"other"}]) {
    assert.deepEqual(await reconcilePolicyReceipt(signal, async () => receipt, async () => read), {status:"unknown"});
  }
  for (const current of [committed,{version:8,reason:"later"}]) {
    assert.deepEqual(await reconcilePolicyReceipt(signal, async () => receipt, async () => current),
      {status:"confirmed",current,replay:true,superseded:current.version>7});
  }
  const cancelled = new AbortController();
  assert.deepEqual(await reconcilePolicyReceipt(cancelled.signal, async () => {
    cancelled.abort(); return receipt;
  }, async () => assert.fail("read after abort")), {status:"unknown"});
  assert.deepEqual(await reconcilePolicyReceipt(cancelled.signal, async () => assert.fail("write after abort"), async () => null), {status:"unknown"});
});
