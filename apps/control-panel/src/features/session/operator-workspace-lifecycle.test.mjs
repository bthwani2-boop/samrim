import assert from "node:assert/strict";
import test from "node:test";
import { identityDevelopmentBrowserOrigin } from "@bthwani/identity";
import { browserLocation, currentSession, json, replacementFamilyId, session } from "../../../tests/operator-browser-fixture.mjs";
import { notifyOperatorSessionChanged } from "./operator-browser-session.ts";
import { observeOperatorWorkspace, sameOperatorWorkspaceAccess } from "./operator-workspace-lifecycle.ts";

const principal = (bound = session(), grants = ["finance"], originalOperator = false) => ({bound, grants, originalOperator});
async function until(condition) {
  const stop = performance.now() + 4000;
  while (!condition()) {
    assert.ok(performance.now() < stop, "native session verification did not settle");
    await new Promise(resolve => setImmediate(resolve));
  }
}
function harness(t, initial = "hidden") {
  browserLocation(t);
  const window = new EventTarget(), document = new EventTarget();
  document.visibilityState = initial;
  let focused = false, dispose, current = principal(), calls = 0, accessCalls = 0, blocked = null, offline = false, onAccess = null, denial = false;
  document.hasFocus = () => focused;
  const states = [];
  t.mock.method(globalThis, "fetch", async (raw, init) => {
    const url = String(raw);
    assert.equal(init.credentials, "include");
    assert.equal(init.method, "GET");
    assert.ok((await navigator.locks.query()).held.some(lock => lock.name === "bthwani.operator.session"));
    if (url === identityDevelopmentBrowserOrigin + "/v1/browser/sessions/current") {
      calls++;
      if (offline) return json({error:"OWNER_UNAVAILABLE"},503);
      const captured = current;
      if (blocked) { const gate = blocked; blocked = null; await gate.promise; }
      return json(captured ? currentSession(captured.bound) : {enabled:true,session:null,familyId:null,renewalRequired:false});
    }
    assert.equal(url, identityDevelopmentBrowserOrigin + "/v1/browser/operators/me/access");
    accessCalls++;
    if (denial) return json({error:"UNAUTHORIZED"},401);
    if (onAccess) { const effect = onAccess; onAccess = null; effect(); }
    if (!current || init.headers["X-Session-Context"] !== "operator:"+current.bound.actorId+":"+current.bound.familyId)
      return json({error:"SESSION_CONTEXT_CHANGED"},409);
    const {familyId, ...session} = current.bound;
    return json({session,familyId,grants:current.grants,originalOperator:current.originalOperator});
  });
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis,"window",{configurable:true,value:window});
  Object.defineProperty(globalThis,"document",{configurable:true,value:document});
  t.after(() => {
    dispose?.();
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else Reflect.deleteProperty(globalThis, "window");
    if (previousDocument) Object.defineProperty(globalThis, "document", previousDocument);
    else Reflect.deleteProperty(globalThis, "document");
  });
  return {window,document,states,get calls(){return calls},get accessCalls(){return accessCalls},
    get status(){return states.at(-1)?.status},
    start(){dispose=observeOperatorWorkspace(value=>states.push(value))},
    stop(){dispose?.()}, set(value){current=value}, offline(value){offline=value}, deny(value){denial=value},
    hold(){blocked=Promise.withResolvers();return blocked}, onAccess(fn){onAccess=fn},
    focus(){focused=true;window.dispatchEvent(new Event("focus"))},
    blur(){focused=false;window.dispatchEvent(new Event("blur"))},
    setFocused(value){focused=value},
    visibility(value){document.visibilityState=value;document.dispatchEvent(new Event("visibilitychange"))}
  };
}
const verified = h => until(()=>h.status==="verified");
async function settled() {
  await navigator.locks.request("bthwani.operator.session",()=>{});
  await new Promise(resolve=>setImmediate(resolve));
}
test("visible workspace expiry reobserves immediately without waiting for polling",async t=>{
  t.mock.timers.enable({apis:["Date","setTimeout","setInterval"],now:Date.now()});
  const h=harness(t,"visible");h.set(principal(session("operator-a",new Date(Date.now()+15000).toISOString())));h.start();await verified(h);
  h.set(principal(session()));t.mock.timers.tick(15001);
  await until(()=>h.calls===2&&h.status==="verified");assert.equal(h.accessCalls,2);
});
test("hidden entry verifies once and ordinary tab hiding preserves evidence", async t=>{
  const h=harness(t); h.start(); await verified(h); assert.equal(h.calls,1);assert.equal(h.accessCalls,1);
  h.visibility("visible");await until(()=>h.calls===2&&h.status==="verified");const before=h.states.slice();
  h.visibility("hidden");assert.deepEqual(h.states,before);
});
test("hidden workspace expiry conceals private data without polling; focus restores only fresh receipt",async t=>{
  t.mock.timers.enable({apis:["Date","setTimeout","setInterval"],now:Date.now()});
  const h=harness(t);const bound=session("operator-a",new Date(Date.now()+60000).toISOString());h.set(principal(bound));h.start();await verified(h);
  t.mock.timers.tick(30000);assert.equal(h.calls,1);assert.equal(h.status,"verified");
  t.mock.timers.tick(30001);assert.equal(h.calls,1);assert.equal(h.status,"checking");
  h.set(principal(session()));h.focus();await verified(h);assert.equal(h.calls,2);
});
test("focused hidden workspace polls while true background does not",async t=>{
  t.mock.timers.enable({apis:["Date","setTimeout","setInterval"],now:Date.now()});
  const h=harness(t);h.setFocused(true);h.start();await verified(h);
  t.mock.timers.tick(30000);await until(()=>h.calls===2&&h.accessCalls===2);await settled();
  h.setFocused(false);t.mock.timers.tick(30000);assert.equal(h.calls,2);
  h.setFocused(true);t.mock.timers.tick(30000);await until(()=>h.calls===3&&h.accessCalls===3);
});
test("outage withdraws evidence and focus retries",async t=>{
  const h=harness(t);h.offline(true);h.start();await until(()=>h.status==="unavailable");h.offline(false);h.focus();await verified(h);assert.equal(h.calls,2);
});
test("focus and visibility coalesce one authoritative return check",async t=>{
  const h=harness(t);h.start();await verified(h);const gate=h.hold();h.focus();await until(()=>h.calls===2);
  h.visibility("visible");gate.resolve();await verified(h);assert.equal(h.calls,2);assert.deepEqual(h.states.map(x=>x.status),["checking","verified","checking","verified"]);
});
test("initial pageshow is not a duplicate restoration",async t=>{
  const h=harness(t,"visible");h.start();await verified(h);h.window.dispatchEvent(Object.assign(new Event("pageshow"),{persisted:false}));await settled();assert.equal(h.calls,1);
});
test("a distinct departure and return supersedes an unfinished verification",async t=>{
  const h=harness(t);h.start();await verified(h);const gate=h.hold();h.focus();await until(()=>h.calls===2);h.visibility("visible");h.blur();h.visibility("hidden");h.set(null);h.focus();h.visibility("visible");gate.resolve();
  await until(()=>h.status==="invalidated");assert.equal(h.calls,3);assert.equal(h.states.filter(x=>x.status==="verified").length,1);
});
test("changed family between session observation and access cannot publish",async t=>{
  const h=harness(t);h.onAccess(()=>h.set(principal({...session(),familyId:replacementFamilyId})));h.start();await until(()=>h.status==="invalidated");assert.ok(!h.states.some(x=>x.status==="verified"));assert.equal(h.accessCalls,1);
});
test("suspended page discards pending evidence; resume cannot adopt a replacement family",async t=>{
  const h=harness(t,"visible");h.start();await verified(h);const gate=h.hold();h.focus();await until(()=>h.calls===2);h.window.dispatchEvent(new Event("pagehide"));assert.equal(h.status,"checking");
  h.set(principal({...session(),familyId:replacementFamilyId}));gate.resolve();await settled();assert.equal(h.status,"checking");h.window.dispatchEvent(new Event("pageshow"));await until(()=>h.status==="invalidated");assert.equal(h.states.filter(x=>x.status==="verified").length,1);
});
test("changed grants invalidate previously admitted workspace",async t=>{
  const h=harness(t);h.start();await verified(h);h.set(principal(session(),["catalog"]));h.focus();await until(()=>h.status==="invalidated");const count=h.calls;h.focus();await settled();assert.equal(h.calls,count);
});
test("changed original operator state invalidates even with identical grants",async t=>{
  const h=harness(t);h.start();await verified(h);h.set(principal(session(),["finance"],true));h.focus();await until(()=>h.status==="invalidated");
});
test("freeze and resume require fresh evidence",async t=>{
  const h=harness(t);h.start();await verified(h);h.document.dispatchEvent(new Event("freeze"));assert.equal(h.status,"checking");h.document.dispatchEvent(new Event("resume"));await verified(h);assert.equal(h.calls,2);
});
test("notification invalidates in-flight verification and disposal retires all browser listeners",async t=>{
  const h=harness(t);h.start();await verified(h);const gate=h.hold();h.focus();await until(()=>h.calls===2);h.set(null);notifyOperatorSessionChanged();await until(()=>h.calls===3);gate.resolve();await until(()=>h.status==="invalidated");h.stop();const before=h.states.slice();h.focus();h.visibility("visible");await settled();assert.deepEqual(h.states,before);
});

test("the shared workspace comparison rejects changed authority independently of expiry and grant order", () => {
  const a = {session: session(), grants: ["finance", "catalog"], originalOperator: false};
  assert.equal(sameOperatorWorkspaceAccess(a, {...a, session: {...a.session, sessionExpiresAt: new Date(Date.now()+300000).toISOString()}, grants: ["catalog", "finance"]}), true);
  for (const changed of [{...a, session: {...a.session, actorId: "operator-b"}}, {...a, session: {...a.session, familyId: replacementFamilyId}}, {...a, grants: ["finance"]}, {...a, grants: ["operations", "catalog"]}, {...a, originalOperator: true}]) {
    assert.equal(sameOperatorWorkspaceAccess(a, changed), false);
  }
});

test("definitive access refusal retires the admitted document and cannot revive it",async t=>{
  const h=harness(t);h.start();await verified(h);h.deny(true);h.focus();await until(()=>h.calls===2&&h.status!=="checking");
  assert.equal(h.status,"invalidated");assert.equal(h.states.at(-1).access,null);
  h.deny(false);h.blur();h.focus();await settled();assert.equal(h.calls,2);assert.equal(h.status,"invalidated");
});

test("route projections consume the exact admitted document generation through final Identity observation", async t => {
  const h = harness(t);
  h.start();
  await verified(h);
  const initial = h.states.at(-1);
  const signal = new AbortController().signal;
  const value = Object.freeze({ projection: "owner" });
  const calls = h.accessCalls;
  assert.equal(await initial.readProjection(signal, async () => value), value);
  assert.equal(h.accessCalls, calls + 1);

  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const pending = initial.readProjection(signal, async () => {
    entered.resolve();
    return gate.promise;
  });
  await entered.promise;
  h.focus();
  assert.equal(initial.current(), false);
  await verified(h);
  const fresh = h.states.at(-1);
  assert.notEqual(fresh, initial);
  const observations = h.accessCalls;
  gate.resolve(value);
  await assert.rejects(pending, /Workspace changed/);
  await assert.rejects(initial.readProjection(signal, async () => assert.fail("retired generation dispatched")), /Workspace changed/);
  assert.equal(h.accessCalls, observations);
  assert.equal(await fresh.readProjection(signal, async () => value), value);
});

test("definitive final projection authority loss retires the whole workspace",async t=>{
  t.mock.timers.enable({apis:["Date"],now:Date.now()+300000});
  for(const mode of ["grants","denial"]){
    await t.test(mode,async child=>{
      const h=harness(child);h.start();await verified(h);
      const initial=h.states.at(-1);
      if(mode==="grants")h.set(principal(session(),["catalog"]));else h.deny(true);
      await assert.rejects(initial.readProjection(new AbortController().signal,async()=>"private"));
      assert.equal(initial.current(),false);
      assert.equal(h.status,"invalidated");
      assert.equal(h.states.at(-1).access,null);
    });
  }
});

test("final projection observation shortens the entire admitted document generation", async t => {
  const start = Date.now()+600000;
  t.mock.timers.enable({apis:["Date","setTimeout","setInterval"],now:start});
  const h=harness(t);
  const long=session("operator-a",new Date(start+120000).toISOString());
  h.set(principal(long));h.start();await verified(h);
  const initial=h.states.at(-1), signal=new AbortController().signal;
  h.set(principal({...long,sessionExpiresAt:new Date(start+1000).toISOString()}));
  assert.equal(await initial.readProjection(signal,async()=>"projection"),"projection");
  h.set(principal(long));
  assert.equal(await initial.readProjection(signal,async()=>"newer observation"),"newer observation");
  t.mock.timers.tick(1001);
  assert.equal(initial.current(),false);
  assert.equal(h.status,"checking");
  await assert.rejects(initial.readProjection(signal,async()=>assert.fail("elapsed projection dispatched")),/Workspace changed/);
  h.focus();await verified(h);
  assert.notEqual(h.states.at(-1),initial);
  assert.equal(initial.current(),false);
});

test("wall rollback and same-family renewal cannot revive an elapsed initiating projection", async t => {
  // Prior timer fixtures advance the shared Identity observation clock.
  const start = Date.now() + 3600000;
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const realNow = performance.now.bind(performance);
  let offset = 0;
  t.mock.method(performance, "now", () => realNow() + offset);
  const h = harness(t);
  h.set(principal(session("operator-a", new Date(start + 1000).toISOString())));
  h.start();
  await verified(h);
  const initial = h.states.at(-1);
  const signal = new AbortController().signal;
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const pending = initial.readProjection(signal, async () => {
    entered.resolve();
    return gate.promise;
  });
  await entered.promise;
  const observations = h.accessCalls;
  offset = 1001;
  t.mock.timers.setTime(start - 10000);
  h.set(principal(session("operator-a", new Date(start + 120000).toISOString())));
  gate.resolve({ old: true });
  await assert.rejects(pending, /Workspace changed/);
  assert.equal(h.accessCalls, observations);
  assert.equal(initial.current(), false);
  await assert.rejects(initial.readProjection(signal, async () => assert.fail("elapsed generation dispatched")), /Workspace changed/);
  h.focus();
  await verified(h);
  const fresh = h.states.at(-1);
  assert.notEqual(initial, fresh);
  assert.equal(await fresh.readProjection(signal, async () => "fresh"), "fresh");
  assert.equal(initial.current(), false);
});
