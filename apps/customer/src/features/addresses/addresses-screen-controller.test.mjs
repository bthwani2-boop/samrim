import assert from "node:assert/strict";
import { test } from "node:test";
import { bindRouteForeground } from "@bthwani/device-readiness/route-foreground";
import { DshPublicError, getCustomerAddress, settleDshOwnerRefusal } from "@bthwani/dsh";
import { createPrivatePresentationScope } from "../access/private-presentation-scope.ts";
import { emptyAddressScreen, openAddressScreen } from "./addresses-screen-controller.ts";

const actor = "customer-a", family = "family-a";
const a = { id: "addr-"+"1".repeat(32), version: 1, cityId: "sanaa", label: "Home", details: "Synthetic address", latitude: 15.3, longitude: 44.2 };
const b = { ...a, id: "addr-"+"2".repeat(32), label: "Office", version: 2 };
const receipt = (items = [a], nextCursor = undefined, expiresAt = Date.now()+100000, owner = actor, session = family) =>
  ({ page: { actorId: owner, items, nextCursor }, expiresAt, familyId: session });
const noAttempt = { kind: "no-attempt" };
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
async function flush() { for (let i=0; i<20; i++) await Promise.resolve(); }
function fixture(t, overrides = {}, options = {}) {
  t.mock.timers.enable({ apis: ["Date","setTimeout","setInterval"], now: 1000 });
  t.mock.method(performance,"now",()=>Date.now()-1000);
  const handlers = new Map();
  const native = { currentState: options.initial ?? "active",
    addEventListener(name,fn) { handlers.set(name,fn); return { remove:()=>handlers.delete(name) }; },
    emit(name,value) { if(name==="change") this.currentState=value; handlers.get(name)?.(value); },
  };
  const views=[], calls=[], visits=[];
  const memory=options.memory ?? {retained:null,notice:null};
  let renew=0;
  const transport={
    list:async(signal,who,after,fam)=>{calls.push(["list",who,after,fam,signal]);return receipt();},
    read:async(signal,who,id,fam)=>{calls.push(["read",who,id,fam,signal]);return {address:id===a.id?a:b,expiresAt:Date.now()+100000};},
    verify:async(signal,who,fam)=>{calls.push(["verify",who,fam,signal]);return {actorId:actor,familyId:family,sessionExpiresAt:new Date(Date.now()+100000).toISOString()};},
    recover:async(who,command,signal,fam)=>{calls.push(["recover",who,command,fam,signal]);return noAttempt;},
    randomUUID:()=> "33333333-3333-4333-8333-333333333333",
    ...overrides,
  };
  let owner;
  const close=bindRouteForeground("android",native,visible=>{
    owner=createPrivatePresentationScope(visible,scope=>{
      const visit=openAddressScreen(scope,options.routeId,memory,transport,v=>views.push(v),()=>{renew++;});
      visits.push(visit);
      return visit.dispose;
    });
    return {sync:owner.sync,hide:owner.hide,stop:owner.dispose};
  });
  t.after(close);
  return {native,memory,calls,views,visits,close,reopen(){owner.hide();owner.sync();},get renew(){return renew;},get state(){return views.at(-1);},get visit(){return visits.at(-1);}};
}

test("foreground owner prevents initial private read, retires late response and restarts only on admission",async t=>{
  const delayed=deferred(), signals=[];
  const f=fixture(t,{list:async signal=>{signals.push(signal);return signals.length===1?delayed.promise:receipt();}},{initial:"background"});
  assert.equal(signals.length,0);
  f.native.emit("change","active");
  assert.equal(signals.length,1);
  const stale=f.visit;
  f.native.emit("blur");
  assert.equal(signals[0].aborted,true);
  delayed.resolve(receipt());
  await flush();
  assert.deepEqual(f.state,emptyAddressScreen);
  assert.equal(f.calls.length,0);
  stale.add();
  await stale.save();
  assert.equal(f.calls.length,0);
  f.native.emit("focus");
  await flush();
  assert.deepEqual(f.state.view.items,[a]);
  assert.deepEqual(f.calls[0].slice(0,4),["recover",actor,undefined,family]);
});

test("draft and map interactions require a live owner; same family restores a draft, switched family discards it",async t=>{
  let switched=false;
  const f=fixture(t,{list:async()=>receipt([a],undefined,Date.now()+100000,actor,switched?"replacement":family)});
  await flush();
  f.visit.choose(a);
  f.visit.updateDraft(d=>({...d,label:"Edited"}));
  f.visit.toggleMap();
  f.state.map.select({latitude:16,longitude:45});
  assert.equal(f.state.draft.latitude,"16");
  assert.equal(f.state.map,null);
  const stale=f.visit;
  f.native.emit("blur");
  stale.updateDraft(d=>({...d,label:"stale"}));
  assert.deepEqual(f.state,emptyAddressScreen);
  f.native.emit("focus");
  await flush();
  assert.equal(f.state.draft.label,"Edited");
  f.native.emit("blur");
  switched=true;
  f.native.emit("focus");
  await flush();
  assert.equal(f.state.view.familyId,"replacement");
  assert.equal(f.state.draft,null);
  assert.equal(f.memory.retained,null);
});

test("new address and unknown result preserve exact submitted draft and reconcile instead of retrying blindly",async t=>{
  let unknown=false;
  t.mock.method(globalThis, "fetch", async () => Response.json({ error: "ADDRESS_NOT_FOUND" }, { status: 404, headers: { "Cache-Control": "no-store" } }));
  const sent=[], signals=[];
  const f=fixture(t,{recover:async(who,command,signal,fam)=>{
    assert.deepEqual([who,fam],[actor,family]);
    assert.ok(signal instanceof AbortSignal);
    assert.equal(signal.aborted,false);
    signals.push(signal);
    if(command){sent.push(command);unknown=true;return {kind:"unknown"};}
    return unknown?{kind:"retry",scope:{id:sent[0].id,expectedVersion:0},expiresAt:Date.now()+100000}:noAttempt;
  },read:async(lifetime,who,id)=>{
    try { return await getCustomerAddress("http://127.0.0.1:3212", Buffer.alloc(32, 14).toString("base64url"), who, id, lifetime); }
    catch (cause) { throw settleDshOwnerRefusal(cause, Date.now()+100000) ?? cause; }
  }});
  await flush();
  f.visit.add();
  f.visit.updateDraft(d=>({...d,cityId:"sanaa",label:"New",details:"Synthetic",latitude:"15.3",longitude:"44.2"}));
  await f.visit.save();
  assert.equal(sent.length,1);
  assert.equal(f.renew,1);
  assert.equal(f.state.view,null);
  assert.equal(signals.length,2);
  assert.notEqual(signals[0],signals[1]);
  assert.ok(signals.every(signal=>signal.aborted));
  f.reopen();
  await flush();
  assert.equal(signals.length,3);
  assert.notEqual(signals[2],signals[0]);
  assert.equal(signals[2].aborted,false);
  assert.equal(f.state.pending.id,sent[0].id);
  assert.equal(f.state.draft.label,"New");
  f.visit.choose(a);
  f.visit.add();
  f.visit.updateDraft(d=>({...d,id:a.id}));
  assert.equal(f.state.draft.id,sent[0].id);
  assert.equal(sent.length,1);
});

test("unadmitted missing-address evidence cannot authorize a replacement draft", async t => {
  const f = fixture(t, {
    recover: async () => ({ kind: "retry", scope: { id: b.id, expectedVersion: 0 }, expiresAt: Date.now()+100000 }),
    read: async () => { throw new DshPublicError(404, "ADDRESS_NOT_FOUND", Date.now()+100000); },
  });
  await flush();
  assert.equal(f.state.phase, "unavailable");
  assert.equal(f.state.draft, null);
  assert.equal(f.memory.retained, null);
});

test("expired evidence cancels an in-flight mutation and late confirmation cannot overwrite recovery memory",async t=>{
  const pending=deferred(), signals=[];
  let reads=0;
  const f=fixture(t,{list:async()=>receipt([a],undefined,++reads===1?1500:Date.now()+100000),
    recover:async(_who,command,signal)=>{
      if(command){signals.push(signal);return pending.promise;}
      return noAttempt;
    }});
  await flush();
  f.visit.choose(a);
  f.visit.updateDraft(d=>({...d,label:"Edited"}));
  const first=f.visit.save();
  assert.equal(signals.length,1);
  t.mock.timers.tick(500);
  await flush();
  assert.equal(signals[0].aborted,true);
  assert.equal(reads,2);
  pending.resolve({kind:"confirmed",address:{...a,version:2,label:"Edited"},expiresAt:Date.now()+100000});
  await first;
  assert.equal(f.renew,0);
  assert.equal(f.state.draft.label,"Edited");
  assert.equal(f.memory.notice,null);
});

test("pagination preserves family and rejects foreign owner before exposing new rows",async t=>{
  const f=fixture(t,{list:async(_signal,who,after,fam)=>{
    if(after){assert.deepEqual([who,after,fam],[actor,a.id,family]);return receipt([b],undefined,Date.now()+100000,"other");}
    return receipt([a],a.id);
  }});
  await flush();
  await f.visit.more();
  assert.equal(f.state.view,null);
  assert.match(f.state.message,/تعذّرت قراءة/);
});

test("successful pagination, direct address edit and confirmed write are bound to the exact owner",async t=>{
  const operations=[];
  const f=fixture(t,{list:async(_signal,who,after,fam)=>{
    if(after){assert.deepEqual([who,after,fam],[actor,a.id,family]);return receipt([b]);}
    return receipt([a],a.id);
  },recover:async(who,command,_signal,fam)=>{
    if(!command)return noAttempt;
    operations.push([who,command,fam]);
    return {kind:"confirmed",address:{...b,label:command.change.label,version:b.version+1},expiresAt:Date.now()+100000};
  }},{routeId:b.id});
  await flush();
  assert.equal(f.state.draft.id,b.id);
  await f.visit.more();
  assert.deepEqual(f.state.view.items,[a,b]);
  f.visit.updateDraft(d=>({...d,label:"Edited office"}));
  await f.visit.save();
  assert.equal(operations.length,1);
  assert.equal(operations[0][1].change.expectedVersion,b.version);
  assert.equal(operations[0][2],family);
  assert.equal(f.memory.retained,null);
  assert.equal(f.renew,1);
  assert.match(f.memory.notice.message,/تم التحقق/);
});

test("uncertain journal requires renewed identity and blocks all writes; denial discards retained data",async t=>{
  let denies=false;
  const f=fixture(t,{recover:async()=>({kind:"unavailable"}),verify:async()=>{
    if(denies)throw new DshPublicError(401,"UNAUTHORIZED");
    return {actorId:actor,familyId:family,sessionExpiresAt:new Date(Date.now()+100000).toISOString()};
  }},{memory:{retained:{actor,familyId:family,draft:{id:a.id,expectedVersion:1,cityId:"sanaa",label:"Old",details:"Synthetic",latitude:"15.3",longitude:"44.2"}},notice:null}});
  await flush();
  assert.equal(f.state.recoveryBlocked,true);
  f.visit.choose(a);
  f.visit.add();
  await f.visit.save();
  assert.equal(f.state.draft,null);
  denies=true;
  t.mock.timers.tick(15000);
  await flush();
  assert.equal(f.state.view,null);
  assert.equal(f.memory.retained,null);
  assert.match(f.state.message,/الجلسة/);
});

test("periodic verification is single-flight and cannot publish across an owner change",async t=>{
  const pending=deferred(), signals=[];
  const f=fixture(t,{verify:async(signal)=>{signals.push(signal);return pending.promise;}});
  await flush();
  t.mock.timers.tick(15000);
  await flush();
  t.mock.timers.tick(15000);
  await flush();
  assert.equal(signals.length,1);
  pending.resolve({actorId:actor,familyId:"replacement",sessionExpiresAt:new Date(Date.now()+100000).toISOString()});
  await flush();
  assert.equal(f.state.view,null);
  assert.equal(signals[0].aborted,true);
});

test("native undefined family and rejected first command do not silently broaden or resubmit",async t=>{
  const writes=[];
  const f=fixture(t,{list:async()=>({...receipt(),familyId:undefined}),recover:async(who,command,_signal,fam)=>{
    assert.equal(who,actor);assert.equal(fam,undefined);
    if(command){writes.push(command);return {kind:"rejected",status:400};}
    return noAttempt;
  }});
  await flush();
  f.visit.choose(a);
  await f.visit.save();
  assert.equal(writes.length,1);
  assert.equal(f.state.view.familyId,undefined);
  assert.equal(f.state.busy,false);
  assert.match(f.state.message,/رفض/);
  assert.equal(f.renew,0);
});

test("address presentation separates unresolved admission, confirmed session loss and unavailable owner",async t=>{
  const pending=deferred();
  let outcome="pending";
  const f=fixture(t,{list:async()=>{
    if(outcome==="pending")return pending.promise;
    if(outcome==="guest")throw new DshPublicError(401,"UNAUTHORIZED");
    if(outcome==="forbidden")throw new DshPublicError(403,"FORBIDDEN");
    if(outcome==="offline")throw new DshPublicError(503,"OWNER_UNAVAILABLE");
    return receipt([]);
  }});
  assert.equal(f.state.phase,"loading");
  assert.equal(f.state.view,null);
  pending.resolve(receipt([]));
  await flush();
  assert.equal(f.state.phase,"ready");
  assert.deepEqual(f.state.view.items,[]);
  for(const [next,phase] of [["guest","session-required"],["forbidden","denied"],["offline","unavailable"]]){
    outcome=next;
    f.reopen();
    await flush();
    assert.equal(f.state.phase,phase);
    assert.equal(f.state.view,null);
    assert.equal(f.state.draft,null);
    assert.equal(f.state.pending,null);
  }
  outcome="ready";
  f.reopen();
  await flush();
  assert.equal(f.state.phase,"ready");
  f.native.emit("blur");
  assert.equal(f.state.phase,"concealed");
});

test("unavailable verification conceals admitted address and does not claim session loss",async t=>{
  const f=fixture(t,{verify:async()=>{throw new DshPublicError(503,"OWNER_UNAVAILABLE");}});
  await flush();
  f.visit.choose(a);
  assert.equal(f.state.phase,"ready");
  t.mock.timers.tick(15000);
  await flush();
  assert.equal(f.state.phase,"unavailable");
  assert.equal(f.state.view,null);
  assert.equal(f.state.draft,null);
  assert.equal(f.memory.retained.draft.id,a.id);
  assert.match(f.state.message,/الاتصال/);
});

test("location editor authority follows the exact form generation, never just component mount", async t=>{
  const f=fixture(t);
  await flush();
  f.visit.choose(a);
  f.visit.toggleMap();
  const first=f.state.map;
  assert.equal(first.isCurrent(),true);
  f.visit.toggleMap();
  f.visit.toggleMap();
  const second=f.state.map;
  assert.notEqual(second.key,first.key);
  assert.equal(first.isCurrent(),false);
  first.select({latitude:0,longitude:0});
  assert.equal(f.state.map,second);
  assert.equal(f.state.draft.latitude,String(a.latitude));
  f.visit.updateDraft(d=>({...d,latitude:"16"}));
  const third=f.state.map;
  assert.notEqual(third.key,second.key);
  assert.equal(second.isCurrent(),false);
  second.select({latitude:1,longitude:1});
  assert.equal(f.state.draft.latitude,"16");
  f.visit.updateDraft(d=>({...d,label:"Kept"}));
  assert.equal(f.state.map,third);
  third.select({latitude:91,longitude:0});
  assert.equal(f.state.map,third);
  third.select({latitude:17,longitude:45});
  assert.equal(f.state.map,null);
  assert.equal(f.state.draft.latitude,"17");
  assert.equal(f.state.draft.label,"Kept");
  f.visit.toggleMap();
  const fourth=f.state.map;
  f.native.currentState="background";
  assert.equal(fourth.isCurrent(),false);
  fourth.select({latitude:0,longitude:0});
  f.native.currentState="active";
  assert.equal(fourth.isCurrent(),false);
  f.native.emit("change","active");
  await flush();
  assert.equal(f.state.map,null);
  assert.equal(f.state.draft.latitude,"17");
  f.visit.toggleMap();
  assert.equal(f.state.map.isCurrent(),true);
  fourth.select({latitude:0,longitude:0});
  assert.equal(f.state.draft.latitude,"17");
});

test("pagination and expiry withdraw an open editor before a replacement can inherit its location",async t=>{
  const pending=deferred();
  const f=fixture(t,{list:async(_signal,_actor,after)=>after?pending.promise:receipt([a],"next",2000)});
  await flush();
  f.visit.choose(a);
  f.visit.toggleMap();
  const first=f.state.map;
  const more=f.visit.more();
  assert.equal(f.state.map,null);
  assert.equal(first.isCurrent(),false);
  first.select({latitude:0,longitude:0});
  pending.resolve(receipt([b]));
  await more;
  assert.equal(f.state.draft.latitude,String(a.latitude));
  f.visit.toggleMap();
  const second=f.state.map;
  assert.equal(second.isCurrent(),true);
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(second.isCurrent(),false);
  assert.equal(f.state.map,null);
  second.select({latitude:0,longitude:0});
  assert.equal(f.memory.retained.draft.latitude,String(a.latitude));
});
