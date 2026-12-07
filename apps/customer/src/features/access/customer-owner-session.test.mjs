import assert from "node:assert/strict";
import { test } from "node:test";
import { DshPublicError, listActorNotifications, markActorNotificationRead, settleDshOwnerRefusal } from "@bthwani/dsh";
import { IdentityClientError } from "@bthwani/identity";
import { createDirectCustomerOwner, createNativeCustomerOwner, readCustomerBrowserState, requireCustomerBrowserState } from "./customer-owner-session.ts";

const actorId = "fixture-customer";
const familyId = "12345678-1234-4234-8234-123456789abc";
const now = Date.parse("2026-12-03T00:00:00Z");
const expiresAt = now + 1000;
const proof = () => ({ actorId, role: "customer", sessionExpiresAt: new Date(expiresAt).toISOString() });
const admission = async () => ({ enabled: true, session: proof() });
const signal = () => new AbortController().signal;
const origin = "http://10.0.2.2:18112";
function native(overrides = {}) {
  return createNativeCustomerOwner({
    origin, readAdmission: admission,
    withRead: async (_signal, read) => ({ kind: "ready", value: await read("synthetic"), expiresAt }),
    ...overrides,
  });
}
function clock(t, expireAtCheck) {
  let wall = now, checks = 0;
  t.mock.method(Date, "now", () => wall);
  t.mock.method(performance, "now", () => {
    if (++checks === expireAtCheck) wall = expiresAt;
    return 0;
  });
  return () => { wall = expiresAt; };
}
function direct(read = async () => ({ enabled: true, renewalRequired: false, session: { ...proof(), familyId } })) {
  return createDirectCustomerOwner({ configured: () => true, observe: read, renew: read });
}

async function acquire(owner, lifetime, actor) {
  return (await owner.execute(lifetime, actor, false, async session => ({
    value: session, expiresAt: Date.parse(session.sessionExpiresAt),
  }))).value;
}

test("Customer admits only live owner-authenticated refusals on both platforms", async t => {
  const bearer = Buffer.alloc(32, 13).toString("base64url");
  for (const platform of ["native", "web"]) for (const mutation of [false, true]) {
    await t.test(`${platform} ${mutation}`, async sub => {
      const expire = clock(sub);
      let status = 403, code = "FORBIDDEN", mode = "live";
      sub.mock.method(globalThis, "fetch", async () => Response.json({ error: code }, { status, headers: { "Cache-Control": "no-store" } }));
      const request = lifetime => mutation
        ? markActorNotificationRead(origin, bearer, actorId, "captain-standing-2", lifetime)
        : listActorNotifications(origin, bearer, actorId, undefined, lifetime);
      const failure = async lifetime => {
        if (mode === "fake") throw new DshPublicError(403, "FORBIDDEN", expiresAt);
        try { return await request(lifetime); }
        catch (error) {
          if (platform === "web" && mode !== "raw") {
            const settled = settleDshOwnerRefusal(error, expiresAt);
            if (settled) throw settled;
          }
          throw error;
        }
      };
      const owner = platform === "native" ? native({
        async withRead(_lifetime, read) {
          try { return { kind: "ready", value: await read(bearer), expiresAt }; }
          catch (error) {
            if (mode === "expired") expire();
            return { kind: "settled-error", error, expiresAt };
          }
        },
      }) : direct();
      if (platform === "web") await acquire(owner, signal());
      const run = () => platform === "native"
        ? owner.execute(signal(), actorId, mutation, (_origin, _bearer, _actor, lifetime) => failure(lifetime))
        : owner.execute(signal(), actorId, mutation, async (_session, lifetime, dispatch) => {
          dispatch();
          if (mode === "expired") {
            try { await failure(lifetime); } catch (error) { expire(); throw error; }
          }
          return { value: await failure(lifetime), expiresAt };
        });
      await assert.rejects(run(), { status: 403, code: "FORBIDDEN", settledExpiresAt: expiresAt });
      mode = "fake";
      await assert.rejects(run(), { code: mutation ? "OPERATION_RESULT_UNKNOWN" : "OWNER_UNAVAILABLE" });
      if (platform === "web") {
        mode = "raw";
        await assert.rejects(run(), { code: mutation ? "OPERATION_RESULT_UNKNOWN" : "OWNER_UNAVAILABLE" });
      }
      mode = "live"; status = 503; code = "OWNER_UNAVAILABLE";
      await assert.rejects(run(), { code: mutation ? "OPERATION_RESULT_UNKNOWN" : "OWNER_UNAVAILABLE" });
      status = 403; code = "FORBIDDEN"; mode = "expired";
      await assert.rejects(run(), { code: mutation ? "OPERATION_RESULT_UNKNOWN" : "UNAUTHORIZED" });
    });
  }
});

test("native Customer verification rejects expiry at the final delivery boundary", async t => {
  clock(t, 2);
  await assert.rejects(native().verifySession(signal(), actorId), { code: "UNAUTHORIZED" });
});
test("direct Customer verification rejects expiry at final delivery after initial family admission", async t => {
  let wall = now, checks = 0;
  t.mock.method(Date, "now", () => wall);
  const owner = direct();
  await acquire(owner, signal());
  t.mock.method(performance, "now", () => { if (++checks === 2) wall = expiresAt; return 0; });
  await assert.rejects(owner.verifySession(signal(), actorId), { code: "UNAUTHORIZED" });
});
test("native owner does not dispatch a read after the original Identity proof expires", async t => {
  const expire = clock(t);
  let dispatched = 0;
  const owner = native({
    async withRead(_signal, read) {
      expire();
      return { kind: "ready", value: await read("synthetic"), expiresAt: expiresAt + 10000 };
    },
  });
  await assert.rejects(owner.execute(signal(), actorId, false, async () => {
    dispatched++;
    return { actorId };
  }), { code: "UNAUTHORIZED" });
  assert.equal(dispatched, 0);
});
test("direct owner cannot dispatch an operation after its initial proof expires", async t => {
  const expire = clock(t);
  const owner = direct();
  await acquire(owner, signal());
  let sent = 0;
  await assert.rejects(owner.execute(signal(), actorId, true, async (_session, _signal, dispatch) => {
    expire();
    dispatch();
    sent++;
    return { value: { actorId }, expiresAt: expiresAt + 1000 };
  }), { code: "UNAUTHORIZED" });
  assert.equal(sent, 0);
});
test("native owner rejects expiry after the final asynchronous exchange", async t => {
  clock(t, 3);
  await assert.rejects(native().execute(signal(), actorId, false, async () => ({ actorId })), { code: "UNAUTHORIZED" });
});
test("direct owner rejects expired final reads and reports dispatched writes as unknown", async t => {
  for (const mutation of [false, true]) {
    await t.test(String(mutation), async sub => {
      const expire = clock(sub);
      const owner = direct();
      await acquire(owner, signal());
      let dispatched = 0;
      await assert.rejects(owner.execute(signal(), actorId, mutation, async (_session, _signal, dispatch) => {
        dispatch(); dispatched++;
        await Promise.resolve(); expire();
        return { value: { actorId }, expiresAt: expiresAt + 1000 };
      }), { code: mutation ? "OPERATION_RESULT_UNKNOWN" : "UNAUTHORIZED" });
      assert.equal(dispatched, 1);
    });
  }
});
test("late Identity denial is unavailable evidence even before the operation timer fires", async t => {
  for (const platform of ["native", "web"]) {
    await t.test(platform, async sub => {
      let elapsed = 0;
      sub.mock.method(Date, "now", () => now);
      sub.mock.method(performance, "now", () => elapsed);
      const read = async () => { elapsed = 15000; throw new IdentityClientError(401, "UNAUTHORIZED"); };
      const pending = platform === "native"
        ? native({ readAdmission: read }).verifySession(signal(), actorId)
        : acquire(direct(read), signal());
      await assert.rejects(pending, { code: "OWNER_UNAVAILABLE" });
    });
  }
});
test("Customer read admission refuses noncanonical or unbound proof without contacting the business owner", async t => {
  t.mock.method(Date, "now", () => now);
  let dispatched = 0;
  let current = proof();
  const owner = native({ readAdmission: async () => ({ enabled: true, session: current }),
    async withRead() { dispatched++; return { kind: "unavailable" }; } });
  for (const session of [
    { ...proof(), sessionExpiresAt: "2027-02-30T00:00:00Z" },
    { ...proof(), sessionExpiresAt: "2027-01-01" },
    { ...proof(), actorId: " customer" },
  ]) {
    current = session;
    await assert.rejects(owner.execute(signal(), undefined, false, async () => assert.fail("invalid Identity proof reached the owner")), { code: "OWNER_UNAVAILABLE" });
  }
  assert.equal(dispatched, 0);
});
test("direct Customer visits share one family admission for initial reads, followups and writes", async () => {
  const first = familyId;
  const second = "12345678-1234-4234-8234-123456789abd";
  let family = first, enabled = true, observations = 0;
  const current = async (_signal, expected) => {
    observations++;
    if (!enabled) return { enabled: false, session: null, renewalRequired: false };
    if (expected && expected.familyId !== family) throw new IdentityClientError(409, "SESSION_CONTEXT_CHANGED");
    return { enabled: true, renewalRequired: false, session: {
      actorId, role: "customer", familyId: family, sessionExpiresAt: new Date(Date.now() + 60000).toISOString(),
    } };
  };
  const visit = direct(current);
  await assert.rejects(acquire(visit, signal(), actorId), { code: "UNAUTHORIZED" });
  assert.equal(observations, 0);
  assert.equal((await acquire(visit, signal())).familyId, first);
  assert.equal((await visit.verifySession(signal(), actorId)).familyId, first);
  assert.equal((await acquire(visit, signal(), actorId)).familyId, first);
  enabled = false;
  await assert.rejects(acquire(visit, signal(), actorId), { code: "OWNER_UNAVAILABLE" });
  enabled = true;
  family = second;
  await assert.rejects(acquire(visit, signal(), actorId), { code: "UNAUTHORIZED" });
  await assert.rejects(acquire(visit, signal()), { code: "UNAUTHORIZED" });
  await assert.rejects(visit.verifySession(signal(), actorId), { code: "UNAUTHORIZED" });
  assert.equal((await acquire(direct(current), signal())).familyId, second);
});

test("only the exact Identity status and code can deny a Customer browser session context", async t => {
  clock(t);
  for (const [status, code, expected] of [
    [409, "SESSION_CONTEXT_CHANGED", "UNAUTHORIZED"],
    [401, "UNAUTHORIZED", "UNAUTHORIZED"],
    [503, "SESSION_CONTEXT_CHANGED", "OWNER_UNAVAILABLE"],
    [409, "UNAUTHORIZED", "OWNER_UNAVAILABLE"],
    [403, "SESSION_CONTEXT_CHANGED", "OWNER_UNAVAILABLE"],
  ]) {
    const owner = direct(async () => { throw new IdentityClientError(status, code); });
    await assert.rejects(owner.execute(signal(), undefined, false, async () => assert.fail("invalid session dispatched")), { code: expected });
  }
});

test("all Customer browser operations share one actor-family and expiry projection", async t => {
  clock(t);
  const otherFamily = "12345678-1234-4234-8234-123456789abd";
  const good = { enabled: true, renewalRequired: false, session: { ...proof(), familyId } };
  let state = good;
  const calls = [];
  const identity = {
    configured: () => true,
    async observe(_signal, expected) { calls.push(["observe", expected]); return state; },
    async renew(_signal, expected) { calls.push(["renew", expected]); return state; },
  };
  await assert.rejects(readCustomerBrowserState(identity, signal(), actorId), { code: "UNAUTHORIZED" });
  await assert.rejects(readCustomerBrowserState(identity, signal(), undefined, familyId), { code: "UNAUTHORIZED" });
  assert.equal(calls.length, 0);
  const admitted = await readCustomerBrowserState(identity, signal(), actorId, familyId, true);
  assert.equal(admitted.expiresAt, expiresAt);
  assert.deepEqual(admitted.session, good.session);
  assert.deepEqual(calls[0], ["renew", { actorId, familyId }]);
  state = { ...good, renewalRequired: true };
  const pending = await readCustomerBrowserState(identity, signal(), actorId, familyId);
  assert.equal(pending.renewalRequired, true);
  assert.deepEqual(calls[1], ["observe", { actorId, familyId }]);
  for (const session of [
    { ...good.session, actorId: "other-customer" },
    { ...good.session, familyId: otherFamily },
  ]) {
    state = { ...good, session };
    await assert.rejects(readCustomerBrowserState(identity, signal(), actorId, familyId), { code: "SESSION_CONTEXT_CHANGED" });
  }
  for (const session of [
    { ...good.session, role: "merchant" },
    { ...good.session, actorId: " malformed" },
    { ...good.session, sessionExpiresAt: new Date(now).toISOString() },
    { ...good.session, sessionExpiresAt: "2027-02-30T00:00:00Z" },
  ]) {
    state = { ...good, session };
    const rejected = await readCustomerBrowserState(identity, signal());
    assert.equal(rejected.session, null);
    assert.equal(rejected.expiresAt, null);
  }
  state = { enabled: false, renewalRequired: false, session: null };
  assert.deepEqual(await readCustomerBrowserState(identity, signal()), { enabled: false, renewalRequired: false, session: null, expiresAt: null });
  const abort = new AbortController();
  const interrupted = { ...identity, async observe() { abort.abort(); return good; } };
  await assert.rejects(readCustomerBrowserState(interrupted, abort.signal), { name: "AbortError" });
});

test("native Customer admission cannot silently accept browser session evidence",async t=>{
  clock(t);
  let dispatched=0;
  const owner=native({readAdmission:async()=>({enabled:true,session:{...proof(),familyId}}),withRead:async()=>{dispatched++;assert.fail("native owner reached");}});
  await assert.rejects(owner.verifySession(signal(),actorId),{code:"UNAUTHORIZED"});
  await assert.rejects(owner.execute(signal(),actorId,false,async()=>assert.fail("operation reached")),{code:"UNAUTHORIZED"});
  assert.equal(dispatched,0);
});


test("Customer owner admission and dispatch cannot regain expired authority after clock rollback", async t => {
  let wall=now, mono=100;
  t.mock.method(Date,"now",()=>wall);
  t.mock.method(performance,"now",()=>mono);
  let dispatched=0;
  const rollBack=()=>{wall=now-10000;mono+=2000;};
  const nativeOwner=native({async withRead(_signal,read){
    rollBack();
    return {kind:"ready",value:await read("synthetic"),expiresAt};
  }});
  await assert.rejects(nativeOwner.execute(signal(),actorId,false,async()=>{
    dispatched++;return {actorId};
  }),{code:"UNAUTHORIZED"});
  assert.equal(dispatched,0);
  wall=now;mono=3000;
  const owner=direct();
  await acquire(owner,signal());
  await assert.rejects(owner.execute(signal(),actorId,true,async(_session,_lifetime,dispatch)=>{
    rollBack();dispatch();dispatched++;
    return {value:{actorId},expiresAt};
  }),{code:"UNAUTHORIZED"});
  assert.equal(dispatched,0);
});
test("standalone Customer browser admission refuses an expired observation after clock rollback",async t=>{
  let wall=now,mono=100;
  t.mock.method(Date,"now",()=>wall);
  t.mock.method(performance,"now",()=>mono);
  const observe=async()=>{
    wall=now-10000;mono+=2000;
    return {enabled:true,renewalRequired:false,session:{...proof(),familyId}};
  };
  const result=await readCustomerBrowserState({configured:()=>true,observe,renew:observe},signal());
  assert.equal(result.session,null);
  assert.equal(result.expiresAt,null);
});

test("an unconfigured native owner cannot acquire credentials or dispatch commerce", async () => {
  const owner = native({ origin: null, readAdmission: async () => assert.fail("unconfigured owner acquired identity"),
    withRead: async () => assert.fail("unconfigured owner acquired credentials") });
  await assert.rejects(owner.execute(signal(), actorId, false, async () => assert.fail("unconfigured owner dispatched")), { code: "OWNER_UNAVAILABLE" });
});

test("Customer owner receipts cannot smuggle fields or accessor-backed session authority", async t => {
  clock(t);
  let reads = 0;
  const hidden = Object.defineProperty(proof(), "extra", { value: "synthetic", enumerable: false });
  const accessor = { ...proof() };
  Object.defineProperty(accessor, "actorId", { enumerable: true, get() { reads++; return actorId; } });
  for (const session of [{ ...proof(), extra: true }, hidden, accessor]) {
    const owner = native({ readAdmission: async () => ({ enabled: true, session }) });
    await assert.rejects(owner.verifySession(signal(), actorId), { code: "OWNER_UNAVAILABLE" });
  }
  const valid = { ...proof(), familyId };
  const browser = { configured: () => true, observe: async () => ({ enabled: true, renewalRequired: false, session: valid }) };
  const admitted = await readCustomerBrowserState(browser, signal());
  assert.notEqual(admitted.session, valid);
  assert.ok(Object.isFrozen(admitted.session));
  for (const session of [{ ...valid, familyId: "not-a-family" }, { ...valid, extra: true }, Object.defineProperty({ ...valid }, "actorId", { enumerable: true, get() { reads++; return actorId; } })]) {
    const state = await readCustomerBrowserState({ ...browser, observe: async () => ({ enabled: true, renewalRequired: false, session }) }, signal());
    assert.equal(state.session, null);
  }
  assert.equal(reads, 0);
});

test("strict operational admission shares one refusal contract across every browser consumer", async t => {
  clock(t);
  const good = { enabled: true, renewalRequired: false, session: { ...proof(), familyId } };
  let state = good, calls = 0;
  const read = async () => { calls++; return state; };
  const identity = { configured: () => true, observe: read, renew: read };
  const admit = () => requireCustomerBrowserState(identity, signal(), actorId, familyId, false, () => now);
  assert.deepEqual(await admit(), { session: good.session, expiresAt });
  for (const [value, code] of [
    [{ ...good, renewalRequired: true }, "UNAUTHORIZED"],
    [{ ...good, session: null }, "UNAUTHORIZED"],
    [{ ...good, enabled: false }, "OWNER_UNAVAILABLE"],
  ]) {
    state = value;
    await assert.rejects(admit(), { code });
  }
  assert.equal(calls, 4);
});

test("native and direct Customer exchanges retain the observed Identity clock before dispatch and final delivery", async t => {
  const {createIdentityExpiryClock,parseVerifiedIdentitySession,parseBrowserIdentitySession,identitySessionClock} = await import("@bthwani/identity");
  for (const platform of ["native","web"]) for (const phase of ["dispatch","settlement"]) await t.test(platform+" "+phase,async t=>{
    const start=Date.now();
    let wall=start, elapsed=100, sent=0;
    t.mock.method(Date,"now",()=>wall);
    t.mock.method(performance,"now",()=>elapsed);
    const source=createIdentityExpiryClock();
    const raw={actorId,role:"customer",sessionExpiresAt:new Date(start+15000).toISOString()};
    const session=platform==="native"?parseVerifiedIdentitySession(raw,source):parseBrowserIdentitySession({...raw,familyId},source);
    wall=start+10000;
    assert.equal(identitySessionClock(session)(),start+10000);
    wall=start;
    const advance=()=>{elapsed+=5001;};
    if(platform==="native"){
      const owner=native({readAdmission:async()=>({enabled:true,session}),withRead:async(_signal,read)=>{
        if(phase==="dispatch")advance();
        return {kind:"ready",value:await read("synthetic"),expiresAt:start+60000};
      }});
      await assert.rejects(owner.execute(signal(),actorId,true,async()=>{sent++;if(phase==="settlement")advance();return {actorId};}),
        {code:phase==="dispatch"?"UNAUTHORIZED":"OPERATION_RESULT_UNKNOWN"});
    }else{
      const owner=direct(async()=>({enabled:true,renewalRequired:false,session}));
      await acquire(owner,signal());
      await assert.rejects(owner.execute(signal(),actorId,true,async(_session,_signal,dispatch)=>{
        if(phase==="dispatch")advance();
        dispatch();sent++;
        if(phase==="settlement")advance();
        return {value:{actorId},expiresAt:start+60000};
      }),{code:phase==="dispatch"?"UNAUTHORIZED":"OPERATION_RESULT_UNKNOWN"});
    }
    assert.equal(sent,phase==="dispatch"?0:1);
  });
});
