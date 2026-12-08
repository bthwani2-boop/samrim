import assert from "node:assert/strict";
import { test } from "node:test";
import { bindRouteForeground } from "@bthwani/device-readiness/route-foreground";
import { createPrivatePresentationScope } from "../access/private-presentation-scope.ts";
import { emptyDeliveryAddressReview, openDeliveryAddressReview } from "./delivery-address-review-controller.ts";

const actor = "customer-a", store = "store-a", family = "family-a";
const identity = { actorId: actor, storeId: store, familyId: family };
const a = { id: "addr-a", cityId: "sanaa", label: "A", details: "fixture", latitude: 15, longitude: 44, version: 1 };
const b = { ...a, id: "addr-b", label: "B", version: 2 };
const receipt = (items = [a,b], nextCursor = undefined, expiresAt = Date.now()+100000) =>
  ({ page: { actorId: actor, items, nextCursor }, familyId: family, expiresAt });
const result = (address, expiresAt = Date.now()+100000) => ({
  value: { actorId: actor, storeId: store, addressId: address.id, status: "SERVICEABLE",
    evidence: { storeCityId: "sanaa", addressCityId: address.cityId, addressVersion: address.version,
      policyVersion: 1, radiusMetres: 100, distanceMetres: 1 } }, expiresAt,
});
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
async function flush() { for (let i=0; i<8; i++) await Promise.resolve(); }
function fixture(t, overrides = {}, initial = "active", context = identity) {
  t.mock.timers.enable({ apis: ["Date","setTimeout","setInterval"], now: 1000 });
  t.mock.method(performance, "now", () => Date.now()-1000);
  const events = new Map();
  const native = { currentState: initial,
    addEventListener(name, cb) { events.set(name,cb); return { remove: () => events.delete(name) }; },
    emit(name, value) { if (name==="change") this.currentState=value; events.get(name)?.(value); },
  };
  const views=[], selections=[], calls=[], visits=[];
  const transport = {
    list: async (signal, who, after, fam) => { calls.push(["list",who,after,fam,signal]); return receipt(); },
    verify: async (signal, who, fam) => { calls.push(["verify",who,fam,signal]); return {actorId:actor,familyId:family,sessionExpiresAt:new Date(Date.now()+100000).toISOString()}; },
    serviceability: async (who, target, address, signal, fam) => {
      calls.push(["select",who,target,address,fam,signal]); return result(address===a.id?a:b);
    },
    ...overrides,
  };
  const dispose=bindRouteForeground("android",native,visible=>{
    const owner=createPrivatePresentationScope(visible,scope=>{
      const visit=openDeliveryAddressReview(scope,context,transport,view=>views.push(view),selection=>selections.push(selection));
      visits.push(visit);
      return visit.dispose;
    });
    return {sync:owner.sync,hide:owner.hide,stop:owner.dispose};
  });
  t.after(dispose);
  return {native,views,selections,calls,visits,dispose,get view(){return views.at(-1);},get visit(){return visits.at(-1);}};
}

test("no private address read before foreground admission; blur retires all work and late reads cannot publish", async t=>{
  const delayed=deferred(), signals=[];
  const f=fixture(t,{list:async(signal,who,after,fam)=>{
    signals.push(signal); assert.deepEqual([who,after,fam],[actor,undefined,family]);
    assert.equal(signal.aborted,false);
    return signals.length===1?delayed.promise:receipt();
  }},"background");
  assert.equal(f.visits.length,0);
  assert.equal(signals.length,0);
  f.native.emit("change","active");
  assert.equal(signals.length,1);
  const old=f.visit;
  f.native.emit("blur");
  assert.equal(signals[0].aborted,true);
  delayed.resolve(receipt());
  await flush();
  assert.deepEqual(f.view,emptyDeliveryAddressReview);
  await old.select(a);
  t.mock.timers.tick(30000);
  assert.equal(signals.length,1);
  assert.equal(f.calls.length,0);
  f.native.emit("focus");
  await flush();
  assert.equal(signals.length,2);
  assert.deepEqual(f.view.page.items,[a,b]);
  assert.notEqual(f.visit,old);
});

test("selection replacement aborts the previous read and only exact current evidence reaches checkout",async t=>{
  const old=deferred(), signals=[];
  const f=fixture(t,{serviceability:async(who,target,id,signal,fam)=>{
    assert.deepEqual([who,target,fam],[actor,store,family]); signals.push(signal);
    return id===a.id?old.promise:result(b);
  }});
  await flush();
  const first=f.visit.select(a);
  await f.visit.select(b);
  assert.equal(signals[0].aborted,true);
  assert.deepEqual(f.selections.at(-1),{id:b.id,version:b.version});
  old.resolve(result(a));
  await first;
  assert.equal(f.view.current.addressId,b.id);
  assert.deepEqual(f.selections.at(-1),{id:b.id,version:b.version});
  await f.visit.select({...a});
  assert.equal(signals.length,2);
  f.native.emit("blur");
  assert.deepEqual(f.view,emptyDeliveryAddressReview);
  assert.equal(f.selections.at(-1),null);
});

test("earliest owner deadline cancels selection and restarts only a foreground entry",async t=>{
  const late=deferred(), signals=[];
  let reads=0;
  const f=fixture(t,{list:async()=>receipt([a,b],undefined,++reads===1?1500:90000),
    serviceability:async(_actor,_store,_id,signal)=>{signals.push(signal);return late.promise;}});
  await flush();
  const first=f.visit.select(a);
  t.mock.timers.tick(500);
  await flush();
  assert.equal(signals[0].aborted,true);
  assert.equal(reads,2);
  late.resolve(result(a));
  await first;
  assert.equal(f.view.current,null);
  assert.equal(f.selections.at(-1),null);
  assert.deepEqual(f.view.page.items,[a,b]);
});

test("pagination binds the cursor and family, rejects foreign receipt and clears parent selection",async t=>{
  const requested=[];
  const f=fixture(t,{list:async(signal,who,after,fam)=>{
    requested.push([who,after,fam,signal]); return after?{...receipt([b]),familyId:"foreign"}:receipt([a],"next");
  }});
  await flush();
  await f.visit.select(a);
  assert.deepEqual(f.selections.at(-1),{id:a.id,version:a.version});
  await f.visit.more();
  assert.deepEqual(requested.map(x=>x.slice(0,3)),[[actor,undefined,family],[actor,"next",family]]);
  assert.equal(f.view.error,true);
  assert.equal(f.view.page,null);
  assert.equal(f.selections.at(-1),null);
  await f.visit.select(a);
  assert.equal(f.calls.filter(x=>x[0]==="select").length,1);
});

test("pagination success preserves existing canonical choices and serviceability rejects wrong address version",async t=>{
  const f=fixture(t,{list:async(_signal,_actor,after)=>after?receipt([b]):receipt([a],"next"),
    serviceability:async()=>result({...b,version:999})});
  await flush();
  await f.visit.more();
  assert.deepEqual(f.view.page.items,[a,b]);
  assert.equal(f.view.page.next,undefined);
  await f.visit.select(b);
  assert.equal(f.view.error,true);
  assert.equal(f.selections.at(-1),null);
});

test("periodic verification has one outstanding request and denies a changed family",async t=>{
  const pending=deferred(), signals=[];
  const f=fixture(t,{verify:async(signal,who,fam)=>{
    signals.push(signal); assert.deepEqual([who,fam],[actor,family]); return pending.promise;
  }});
  await flush();
  t.mock.timers.tick(15000);
  await flush();
  t.mock.timers.tick(15000);
  await flush();
  assert.equal(signals.length,1);
  pending.resolve({actorId:actor,familyId:"replacement",sessionExpiresAt:new Date(Date.now()+10000).toISOString()});
  await flush();
  assert.equal(f.view.error,true);
  assert.equal(f.view.page,null);
  assert.equal(f.selections.at(-1),null);
  assert.equal(signals[0].aborted,true);
  t.mock.timers.tick(15000);
  assert.equal(signals.length,1);
});

test("native undefined family remains explicitly bound and owner failure conceals all state",async t=>{
  const f=fixture(t,{list:async(_signal,who,_after,fam)=>{
    assert.equal(who,actor); assert.equal(fam,undefined); return {...receipt(),familyId:undefined};
  },serviceability:async(_who,_store,_id,_signal,fam)=>{
    assert.equal(fam,undefined); throw Error("owner unavailable");
  }},"active",{...identity,familyId:undefined});
  await flush();
  assert.deepEqual(f.view.page.items,[a,b]);
  await f.visit.select(a);
  assert.deepEqual(f.view,{...emptyDeliveryAddressReview,error:true});
  assert.equal(f.selections.at(-1),null);
});


test("a replacement chosen synchronously during cancellation owns the next dispatch and parent selection", async t => {
  const c = { ...a, id: "addr-c", version: 3 };
  const pending = deferred(), calls = [];
  let third;
  const f = fixture(t, {
    list: async () => receipt([a,b,c]),
    serviceability: async (_actor,_store,id,signal) => {
      calls.push([id,signal]);
      if (id === a.id) {
        signal.addEventListener("abort", () => { third = f.visit.select(c); }, { once: true });
        return pending.promise;
      }
      return result(id === b.id ? b : c);
    },
  });
  await flush();
  const first = f.visit.select(a);
  await f.visit.select(b);
  await third;
  pending.resolve(result(a));
  await first;
  assert.deepEqual(calls.map(([id]) => id), [a.id,c.id]);
  assert.equal(calls[0][1].aborted, true);
  assert.equal(calls[1][1].aborted, false);
  assert.equal(f.view.current.addressId, c.id);
  assert.deepEqual(f.selections.at(-1), { id: c.id, version: c.version });
});

test("a cancellation callback retiring the visit prevents a replacement from restoring private state", async t => {
  const pending = deferred(), calls = [];
  const f = fixture(t, {
    serviceability: async (_actor,_store,id,signal) => {
      calls.push(id);
      if (id === a.id) {
        signal.addEventListener("abort", () => f.native.emit("blur"), { once: true });
        return pending.promise;
      }
      return result(b);
    },
  });
  await flush();
  const first = f.visit.select(a);
  await f.visit.select(b);
  pending.resolve(result(a));
  await first;
  assert.deepEqual(calls, [a.id]);
  assert.deepEqual(f.view, emptyDeliveryAddressReview);
  assert.equal(f.selections.at(-1), null);
  f.native.emit("focus");
  await flush();
  assert.deepEqual(f.view.page.items,[a,b]);
  assert.equal(f.view.current,null);
});

test("a selection entered by a publication observer prevents the superseded receipt from reaching the parent", async t => {
  const pending = deferred(), views = [], selections = [], calls = [];
  let visit, nested;
  const scope = createPrivatePresentationScope(() => true, entry => {
    visit = openDeliveryAddressReview(entry,identity,{
      list: async () => receipt(),
      verify: async () => ({actorId:actor,familyId:family,sessionExpiresAt:new Date(Date.now()+100000).toISOString()}),
      serviceability: async (_actor,_store,id) => {
        calls.push(id);
        return id === a.id ? result(a) : pending.promise;
      },
    }, view => {
      views.push(view);
      if (view.current?.addressId === a.id) nested = visit.select(b);
    }, selection => selections.push(selection));
    return visit.dispose;
  });
  t.after(() => scope.dispose());
  scope.sync();
  await flush();
  await visit.select(a);
  assert.deepEqual(calls,[a.id,b.id]);
  assert.equal(selections.some(selection => selection?.id === a.id),false);
  pending.resolve(result(b));
  await nested;
  assert.equal(views.at(-1).current.addressId,b.id);
  assert.deepEqual(selections.at(-1),{id:b.id,version:b.version});
});
