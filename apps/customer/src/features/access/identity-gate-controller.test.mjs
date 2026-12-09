import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

test("verified login replaces the route without a success screen; account retains session actions", () => {
  const screen = readFileSync(new URL("./identity-gate.tsx", import.meta.url), "utf8");
  const account = readFileSync(new URL("../account/account-screen.tsx", import.meta.url), "utf8");
  assert.match(screen, /!account && !busy && lifecycle.current === owner && owner\?\.confirmed\(displayed\)/);
  assert.match(screen, /router\.replace\(destination\)/);
  assert.match(screen, /if \(identityConfirmed\) return null/);
  assert.doesNotMatch(screen, /customer-identity-verified|متابعة إلى القسم المطلوب|متابعة إلى المحفظة/);
  assert.match(account, /<CustomerIdentityGate account><FavoriteStores \/><\/CustomerIdentityGate>/);
  assert.doesNotMatch(account, /إدارة جلسة الحساب/);
  assert.match(screen, /owner\?\.signOut\(displayed\)/);
  assert.match(screen, /identityConfirmed && session \? <View key=\{JSON\.stringify\(\[session\.actorId, session\.familyId\]\)\}>\{children\}/);
});

test("identity gate uses canonical presentation lifetime and no local session expiry scheduler", () => {
  const screen = readFileSync(new URL("./identity-gate.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(screen, /createIdentityExpiryClock|scheduleCustomerEvidenceExpiry|setInterval|setTimeout/);
  assert.match(screen, /createCustomerIdentityGate\(/);
});

import { bindRouteForeground } from "@bthwani/device-readiness/route-foreground";
import { IdentityClientError } from "@bthwani/identity";
import { createCustomerIdentityGate, emptyIdentityGate } from "./identity-gate-controller.ts";

const actor = "customer-a", family = "family-a";
const session = (expiresAt = Date.now()+120000, role = "customer", actorId = actor, familyId = family) =>
  ({ actorId, role, familyId, sessionExpiresAt: new Date(expiresAt).toISOString() });
const signedOut = { enabled: true, session: null };
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
async function flush() { for(let i=0;i<20;i++) await Promise.resolve(); }

function harness(t, overrides = {}, initial = "active") {
  t.mock.timers.enable({ apis: ["Date","setTimeout","setInterval"], now: 1000 });
  t.mock.method(performance,"now",()=>Date.now()-1000);
  const events = new Map(), views = [], calls = [];
  const native = { currentState: initial,
    addEventListener(name,fn){events.set(name,fn);return {remove:()=>events.delete(name)};},
    emit(name,value){if(name==="change")this.currentState=value;events.get(name)?.(value);}
  };
  const transport = {
    read:async signal=>{calls.push(["read",signal]);return signedOut;},
    request:async(phone,signal)=>{calls.push(["request",phone,signal]);return "fixture-ticket";},
    verify:async(ticket,code,signal)=>{calls.push(["verify",ticket,code,signal]);return session();},
    leave:async(signal,who,fam)=>{calls.push(["leave",who,fam,signal]);},
    ...overrides,
  };
  let owner;
  const close = bindRouteForeground("android",native,active=>{
    owner=createCustomerIdentityGate(active,transport,view=>views.push(view));
    return {sync:owner.sync,hide:owner.hide,stop:owner.stop};
  });
  t.after(close);
  return {native,calls,owner,close,get state(){return views.at(-1)??emptyIdentityGate;}};
}

test("no private read before foreground; a late admission cannot restore a concealed session",async t=>{
  const pending=deferred(),signals=[];
  const h=harness(t,{read:async signal=>{signals.push(signal);return signals.length===1?pending.promise:signedOut;}},"background");
  assert.equal(signals.length,0);
  h.native.emit("change","active");
  assert.equal(signals.length,1);
  h.native.emit("blur");
  assert.equal(signals[0].aborted,true);
  pending.resolve({enabled:true,session:session()});
  await flush();
  assert.equal(h.state.session,null);
  assert.equal(h.state.enabled,null);
  h.native.emit("focus");
  await flush();
  assert.equal(signals.length,2);
  assert.equal(h.state.enabled,true);
  assert.equal(h.owner.confirmed(h.state),false);
});

test("request, verify, navigation and sign-out use only the admitted customer session and exact family",async t=>{
  const h=harness(t);
  await flush();
  h.owner.setPhone("invalid");
  h.owner.requestCode(h.state);
  assert.equal(h.calls.length,1);
  h.owner.setPhone("777123456");
  const form=h.state;
  h.owner.requestCode(form);
  h.owner.requestCode(form);
  await flush();
  assert.equal(h.calls.filter(c=>c[0]==="request").length,1);
  assert.equal(h.state.ticket,"fixture-ticket");
  h.owner.setCode("123");
  h.owner.verify(h.state);
  assert.equal(h.calls.filter(c=>c[0]==="verify").length,0);
  h.owner.setCode("123456");
  h.owner.verify(h.state);
  await flush();
  const grant=h.state;
  assert.equal(h.owner.confirmed(grant),true);
  assert.equal(h.state.ticket,"");
  assert.equal(h.state.phone,"");
  assert.equal(h.state.code,"");
  h.owner.signOut(grant);
  h.owner.signOut(grant);
  await flush();
  assert.equal(h.calls.filter(c=>c[0]==="leave").length,1);
  assert.deepEqual(h.calls.find(c=>c[0]==="leave").slice(1,3),[actor,family]);
  assert.equal(h.owner.confirmed(grant),false);
  assert.equal(h.state.session,null);
});

test("non-Customer or expired receipts never grant navigation and require fresh admission",async t=>{
  let count=0;
  const h=harness(t,{read:async()=>({enabled:true,session:++count===1?session(Date.now()+5000,"merchant"):session(Date.now()-1)})});
  await flush();
  assert.equal(h.owner.confirmed(h.state),false);
  assert.equal(h.state.enabled,null);
  h.owner.refresh(h.state);
  await flush();
  assert.equal(h.state.session,null);
  assert.equal(h.state.enabled,null);
});

test("expiry retires pending silent verification; old result cannot replace a new admission",async t=>{
  let reads=0;
  const pending=deferred(),signals=[];
  const h=harness(t,{read:async signal=>{
    signals.push(signal);
    if(++reads===1)return {enabled:true,session:session(32000)};
    if(reads===2)return pending.promise;
    return signedOut;
  }});
  await flush();
  const original=h.state;
  assert.equal(h.owner.confirmed(original),true);
  t.mock.timers.tick(30000);await flush();
  assert.equal(reads,2);
  t.mock.timers.tick(1000);await flush();
  assert.equal(reads,3);
  assert.equal(signals[1].aborted,true);
  pending.resolve({enabled:true,session:session()});
  await flush();
  assert.equal(h.state.session,null);
  assert.equal(h.owner.confirmed(original),false);
});

test("timed-out reads release only their slot; a late result cannot replace retry",async t=>{
  const pending=deferred(),signals=[];
  const h=harness(t,{read:async signal=>{signals.push(signal);return signals.length===1?pending.promise:signedOut;}});
  t.mock.timers.tick(20000);await flush();
  assert.equal(signals[0].aborted,true);
  assert.equal(h.state.busy,false);
  h.owner.refresh(h.state);await flush();
  assert.equal(signals.length,2);
  pending.resolve({enabled:true,session:session()});
  await flush();
  assert.equal(h.state.session,null);
  assert.equal(h.state.enabled,true);
});

test("timed-out credential operation is not replayed or published; explicit recheck required",async t=>{
  const pending=deferred(),signals=[];
  const h=harness(t,{verify:async(_ticket,_code,signal)=>{signals.push(signal);return pending.promise;}});
  await flush();
  h.owner.setPhone("777123456");h.owner.requestCode(h.state);await flush();
  h.owner.setCode("123456");h.owner.verify(h.state);
  t.mock.timers.tick(20000);await flush();
  assert.equal(signals[0].aborted,true);
  assert.equal(h.state.busy,true);
  h.owner.refresh(h.state);h.owner.verify(h.state);
  assert.equal(signals.length,1);
  pending.resolve(session());await flush();
  assert.equal(h.state.session,null);
  assert.equal(h.state.busy,false);
  assert.equal(h.state.enabled,null);
  h.owner.refresh(h.state);await flush();
  assert.equal(h.state.enabled,true);
});

test("blur aborts credential flow, stop clears challenge and stale actions cannot dispatch",async t=>{
  const pending=deferred(),signals=[];
  const h=harness(t,{request:async(_phone,signal)=>{signals.push(signal);return pending.promise;}});
  await flush();
  h.owner.setPhone("777123456");
  const form=h.state;
  h.owner.requestCode(form);
  h.native.emit("blur");
  assert.equal(signals[0].aborted,true);
  pending.resolve("late-ticket");await flush();
  assert.equal(h.state.ticket,"");
  h.owner.requestCode(form);
  assert.equal(signals.length,1);
  h.native.emit("focus");await flush();
  h.close();
  assert.equal(h.state.phone,"");
  assert.equal(h.state.code,"");
  assert.equal(h.state.ticket,"");
});

test("unknown sign-out never confirms the former session or automatically replays leave",async t=>{
  const h=harness(t,{read:async()=>({enabled:true,session:session()}),
    leave:async(signal,who,fam)=>{h.calls.push(["leave",who,fam,signal]);throw new IdentityClientError(502,"OPERATION_RESULT_UNKNOWN");}});
  await flush();
  const grant=h.state;
  h.owner.signOut(grant);await flush();
  assert.equal(h.state.enabled,null);
  assert.equal(h.state.session,null);
  assert.equal(h.owner.confirmed(grant),false);
  h.owner.signOut(grant);
  assert.equal(h.calls.filter(c=>c[0]==="leave").length,1);
});

test("expiry observed before timer prevents stale navigation or logout",async t=>{
  const h=harness(t,{read:async()=>({enabled:true,session:session(1500)})});
  await flush();
  const grant=h.state;
  t.mock.timers.setTime(1600);
  assert.equal(h.owner.confirmed(grant),false);
  assert.equal(h.owner.visible(grant).session,null);
  h.owner.signOut(grant);
  assert.equal(h.calls.filter(c=>c[0]==="leave").length,0);
});



test("elapsed credential budget cannot settle before a delayed timer callback",async t=>{
  const pending=deferred(),signals=[];
  const h=harness(t,{verify:async(_ticket,_code,signal)=>{signals.push(signal);return pending.promise;}});
  let elapsed=0;
  t.mock.method(performance,"now",()=>elapsed);
  await flush();
  h.owner.setPhone("777123456");h.owner.requestCode(h.state);await flush();
  h.owner.setCode("123456");h.owner.verify(h.state);
  elapsed=20000;
  pending.resolve(session());await flush();
  assert.equal(signals[0].aborted,true);
  assert.equal(h.state.session,null);
  assert.equal(h.state.enabled,null);
  assert.equal(h.state.busy,false);
});

test("a fully renewed customer receipt replaces the old evidence without reviving it",async t=>{
  let reads=0;
  const h=harness(t,{read:async()=>({enabled:true,session:session(++reads===1?41000:100000)})});
  await flush();
  const original=h.state;
  t.mock.timers.tick(30000);await flush();
  const replacement=h.state;
  assert.equal(h.owner.confirmed(original),false);
  assert.equal(h.owner.confirmed(replacement),true);
  t.mock.timers.tick(10000);await flush();
  assert.equal(reads,2);
  assert.equal(h.owner.confirmed(replacement),true);
});


test("deadline reached during final Identity observation denies a session and releases only the read",async t=>{
  const pending=deferred(),signals=[];
  const h=harness(t,{read:async signal=>{signals.push(signal);return signals.length===1?pending.promise:signedOut;}});
  let mono=100,advance=false;
  const wall=Date.now();
  t.mock.method(performance,"now",()=>mono);
  t.mock.method(Date,"now",()=>{if(advance){advance=false;mono=20100;}return wall;});
  advance=true;
  pending.resolve({enabled:true,session:session(wall+120000)});
  await flush();
  assert.equal(h.state.session,null);
  assert.equal(h.owner.confirmed(h.state),false);
  assert.equal(signals[0].aborted,true);
  assert.equal(h.state.busy,false);
  h.owner.refresh(h.state);
  await flush();
  assert.equal(signals.length,2);
  assert.equal(h.state.enabled,true);
});

test("expiry during credential settlement cannot confirm authentication",async t=>{
  const pending=deferred(),signals=[];
  const h=harness(t,{verify:async(_ticket,_code,signal)=>{signals.push(signal);return pending.promise;}});
  await flush();
  let mono=100,advance=false;
  const wall=Date.now();
  t.mock.method(performance,"now",()=>mono);
  t.mock.method(Date,"now",()=>{if(advance){advance=false;mono=20100;}return wall;});
  h.owner.setPhone("777123456");h.owner.requestCode(h.state);await flush();
  h.owner.setCode("123456");h.owner.verify(h.state);
  const verified=session(wall+120000);
  advance=true;
  pending.resolve(verified);await flush();
  assert.equal(signals[0].aborted,true);
  assert.equal(h.owner.confirmed(h.state),false);
  assert.equal(h.state.session,null);
  assert.equal(h.state.busy,false);
});

test("timer retirement is part of final admission rather than an unobserved gap",async t=>{
  const pending=deferred(),signals=[];
  const h=harness(t,{read:async signal=>{signals.push(signal);return pending.promise;}});
  let mono=100,advance=false;
  t.mock.method(performance,"now",()=>mono);
  const clear=globalThis.clearTimeout;
  t.mock.method(globalThis,"clearTimeout",handle=>{clear(handle);if(advance){advance=false;mono=20100;}});
  const verified=session();
  advance=true;
  pending.resolve({enabled:true,session:verified});await flush();
  assert.equal(signals[0].aborted,true);
  assert.equal(h.owner.confirmed(h.state),false);
  assert.equal(h.state.session,null);
  assert.equal(h.state.busy,false);
});

test("a foreground observation that retires its work cannot publish or confirm that generation",async t=>{
  let interrupt=false,reads=0,owner,view,resolve;
  owner=createCustomerIdentityGate(()=>{
    if(interrupt){interrupt=false;owner.hide();}
    return true;
  },{
    read:async()=>{reads++;return new Promise(done=>{resolve=done;});},
    request:async()=>assert.fail("unexpected request"),
    verify:async()=>assert.fail("unexpected verify"),
    leave:async()=>assert.fail("unexpected sign-out"),
  },next=>{view=next;});
  t.after(owner.stop);
  owner.sync();
  const first=resolve;
  interrupt=true;
  first({enabled:true,session:session()});
  await flush();
  assert.equal(reads,1);
  assert.equal(view.session,null);
  assert.equal(owner.confirmed(view),false);
  owner.sync();
  resolve({enabled:true,session:session()});
  await flush();
  const admitted=view;
  assert.equal(owner.confirmed(admitted),true);
  interrupt=true;
  assert.equal(owner.confirmed(admitted),false);
  assert.equal(view.session,null);
});
