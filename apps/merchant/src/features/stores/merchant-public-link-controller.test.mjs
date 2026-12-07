import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

test("every Merchant link consumer binds verified workspace access before OS handoff", () => {
  const source = path => readFileSync(new URL(path, import.meta.url), "utf8");
  assert.match(source("./merchant-public-link.tsx"), /controller\.bindWorkspace\(access\)/);
  assert.match(source("./merchant-public-link.tsx"), /useSyncExternalStore\(controller.subscribe, controller.getSnapshot, controller.getServerSnapshot\)/);
  assert.doesNotMatch(source("./merchant-public-link.tsx"), /useRef\(|new AbortController|useEffect\(/);
  assert.match(source("./merchant-store-directory.tsx"), /<MerchantPublicLink[^>]*access=\{access\}/);
  assert.match(source("../catalog/merchant-private-catalog.tsx"), /<MerchantPublicLink[^>]*access=\{access\}/);
  assert.match(source("../navigation/merchant-workspace.tsx"), /<MerchantPrivateCatalog[^>]*access=\{access\}/);
});

import { createMerchantPublicLinkController } from "./merchant-public-link-controller.ts";

const actorId = "merchant-a", storeId = "store-a", customerOrigin = "https://customer.example";
const scope = { actorId, storeId, customerOrigin };
const targetLink = `${customerOrigin}/storefront/store-a`;
const turn = () => new Promise(resolve => setImmediate(resolve));
function fixture(t, opts = {}) {
  const session = { actorId, role: "merchant", sessionExpiresAt: new Date(Date.now()+120000).toISOString() };
  const admitted = { foreground: true, enabled: true, busy: false, session, standing: {session, value: {actorId, stores: [{id: storeId, published:true}]}} };
  let parent = {...admitted, foreground:false};
  const listeners = new Set(), reads = [], handoffs = [];
  const source = {getSnapshot:()=>parent, subscribe(fn){listeners.add(fn);return()=>listeners.delete(fn);}};
  const publish = next => {parent=next;for(const fn of [...listeners]) fn();};
  const owner = createMerchantPublicLinkController(opts.scope??scope,opts.published??true,opts.native??false,
    (scope,signal)=>new Promise((resolve,reject)=>reads.push({scope,signal,resolve:(value,expiresAt=Date.parse(session.sessionExpiresAt))=>resolve({value,expiresAt}),reject})),
    (action,link,target)=>new Promise((resolve,reject)=>handoffs.push({action,link,target,resolve,reject})));
  const stop = owner.bindWorkspace(source);t.after(stop);
  return {owner,source,admitted,reads,handoffs,publish,stop,listeners,view:owner.getSnapshot,setParent(next){parent=next;}};
}
test("only an explicit current admitted action verifies and hands off exact Store link", async t=>{
  const f=fixture(t);
  assert.equal(f.view().foreground,false);
  await f.owner.act(f.view(),"open");
  f.publish(f.admitted);
  assert.equal(f.view().available,true);
  await f.owner.act(f.view(),"share");
  assert.equal(f.reads.length,0);
  const action=f.owner.act(f.view(),"copy");
  assert.equal(f.view().busy,true);
  await f.owner.act(f.view(),"open");
  assert.equal(f.reads.length,1);
  assert.deepEqual(f.reads[0].scope,scope);
  f.reads[0].resolve(targetLink);await turn();
  assert.deepEqual({...f.handoffs[0],resolve:undefined,reject:undefined},{action:"copy",link:targetLink,target:"المتجر",resolve:undefined,reject:undefined});
  f.handoffs[0].resolve("copied");await action;
  assert.equal(f.view().busy,false);assert.equal(f.view().notice,"copied");
});
test("native Offer share retains exact original scope and variant",async t=>{
  const input={...scope,offer:{id:"offer-a",variantId:"variant-a"}};
  const f=fixture(t,{scope:input,native:true});input.offer.id="changed";
  f.publish(f.admitted);const p=f.owner.act(f.view(),"share");
  assert.deepEqual(f.reads[0].scope.offer,{id:"offer-a",variantId:"variant-a"});
  const link=targetLink+"?offer=offer-a";f.reads[0].resolve(link);await turn();
  assert.equal(f.handoffs[0].link,link);assert.equal(f.handoffs[0].target,"العرض");
  f.handoffs[0].resolve("shared");await p;assert.equal(f.view().notice,"shared");
});
test("foreign actor or Store, hidden workspace, unpublished and invalid origin deny without reads",async t=>{
  const f=fixture(t);
  f.publish({...f.admitted,session:{...f.admitted.session,actorId:"foreign"}});
  assert.equal(f.view().foreground,false);
  f.publish({...f.admitted,standing:{...f.admitted.standing,value:{actorId,stores:[{id:"other",published:true}]}}});
  assert.equal(f.view().foreground,false);
  f.publish({...f.admitted,standing:{...f.admitted.standing,value:{actorId,stores:[{id:storeId,published:false}]}}});
  assert.equal(f.view().published,false);await f.owner.act(f.view(),"copy");assert.equal(f.reads.length,0);
  const u=fixture(t,{published:false});u.publish(u.admitted);assert.equal(u.view().available,false);
  const bad=fixture(t,{scope:{...scope,customerOrigin:"javascript:alert(1)"}});bad.publish(bad.admitted);
  assert.equal(bad.view().available,false);await bad.owner.act(bad.view(),"open");assert.equal(bad.reads.length,0);
});
test("blur retires proof and stale action; only fresh proof may deliver",async t=>{
  const f=fixture(t);f.publish(f.admitted);const stale=f.view();const p=f.owner.act(stale,"open");
  f.publish({...f.admitted,foreground:false});assert.equal(f.reads[0].signal.aborted,true);
  f.publish(f.admitted);await f.owner.act(stale,"open");assert.equal(f.reads.length,1);
  const fresh=f.owner.act(f.view(),"copy");f.reads[0].resolve(targetLink);await p;
  assert.equal(f.handoffs.length,0);assert.equal(f.view().busy,true);
  f.reads[1].resolve(targetLink);await turn();f.handoffs[0].resolve("fresh");await fresh;
  assert.equal(f.view().notice,"fresh");
});
test("retired noncancelable handoff cannot report stale completion or admit duplicate handoff",async t=>{
  const f=fixture(t);f.publish(f.admitted);const p=f.owner.act(f.view(),"open");
  f.reads[0].resolve(targetLink);await turn();assert.equal(f.handoffs.length,1);
  f.publish({...f.admitted,foreground:false});f.publish(f.admitted);
  assert.equal(f.view().busy,true);await f.owner.act(f.view(),"copy");assert.equal(f.reads.length,1);
  f.handoffs[0].resolve("old");await p;assert.equal(f.view().notice,"");assert.equal(f.view().busy,false);
  const fresh=f.owner.act(f.view(),"copy");f.reads[1].resolve(targetLink);await turn();
  f.handoffs[1].resolve("fresh");await fresh;assert.equal(f.view().notice,"fresh");
});
test("owner mismatch and failed proof deny handoff, platform rejection never auto-copies",async t=>{
  const f=fixture(t);f.publish(f.admitted);
  const p=f.owner.act(f.view(),"open");f.reads[0].resolve(targetLink+"-foreign");await p;
  assert.equal(f.handoffs.length,0);assert.match(f.view().notice,/تعذّر/);
  const q=f.owner.act(f.view(),"copy");f.reads[1].reject(Error("denied"));await q;assert.equal(f.handoffs.length,0);
  const r=f.owner.act(f.view(),"open");f.reads[2].resolve(targetLink);await turn();
  f.handoffs[0].reject(Error("OS failure"));await r;assert.equal(f.handoffs.length,1);assert.match(f.view().notice,/تعذّر/);
});
test("synchronous withdrawal before read and live withdrawal without notification before handoff fail closed",async t=>{
  const f=fixture(t);f.publish(f.admitted);
  const unsubscribe=f.owner.subscribe(()=>{if(f.view().busy)f.publish({...f.admitted,foreground:false});});
  await f.owner.act(f.view(),"open");assert.equal(f.reads.length,0);unsubscribe();
  f.publish(f.admitted);const p=f.owner.act(f.view(),"copy");
  f.setParent({...f.admitted,foreground:false});f.reads[0].resolve(targetLink);await p;
  assert.equal(f.handoffs.length,0);assert.equal(f.view().foreground,false);
});
test("publication withdrawal cancels owner proof; renewed publication requires fresh explicit action",async t=>{
  const f=fixture(t);f.publish(f.admitted);const p=f.owner.act(f.view(),"open");
  f.publish({...f.admitted,standing:{...f.admitted.standing,value:{actorId,stores:[{id:storeId,published:false}]}}});
  assert.equal(f.reads[0].signal.aborted,true);assert.equal(f.view().published,false);
  f.reads[0].resolve(targetLink);await p;assert.equal(f.handoffs.length,0);
  f.publish(f.admitted);assert.equal(f.reads.length,1);assert.equal(f.view().notice,"");
});
test("binding has one writer and teardown or failed subscription cannot retain old admission",async t=>{
  const f=fixture(t);f.publish(f.admitted);
  assert.throws(()=>f.owner.bindWorkspace(f.source),/STORE_VIEW_ALREADY_BOUND/);
  f.stop();assert.equal(f.listeners.size,0);assert.equal(f.view().foreground,false);
  assert.throws(()=>f.owner.bindWorkspace({getSnapshot:f.source.getSnapshot,subscribe(){throw Error("subscription");}}),/subscription/);
  const stop=f.owner.bindWorkspace(f.source);t.after(stop);
  f.stop();assert.equal(f.view().available,true);
  const p=f.owner.act(f.view(),"open");stop();assert.equal(f.reads[0].signal.aborted,true);
  f.reads[0].resolve(targetLink);await p;assert.equal(f.handoffs.length,0);
});

test("server snapshot remains hidden and immutable before or during live admission",t=>{
  const f=fixture(t);const initial=f.owner.getServerSnapshot();assert.equal(initial.foreground,false);assert.equal(Object.isFrozen(initial),true);
  f.publish(f.admitted);assert.equal(f.view().foreground,true);assert.equal(f.owner.getServerSnapshot(),initial);
});

test("a replaced workspace visit cannot deliver a previously verified public link", async t => {
  const f = fixture(t);
  const first = { ...f.admitted, visit: {} };
  f.publish(first);
  const retained = f.view();
  const pending = f.owner.act(retained, "copy");
  f.setParent({ ...first, visit: {} });
  f.reads[0].resolve(targetLink);
  await turn();
  for (const handoff of f.handoffs) handoff.resolve("unexpected");
  await pending;
  assert.equal(f.handoffs.length, 0);
  assert.notEqual(f.view(), retained);
  await f.owner.act(retained, "open");
  assert.equal(f.reads.length, 1);
});

test("unnotified publication withdrawal conceals a previously actionable link", async t => {
  const f = fixture(t);
  f.publish(f.admitted);
  const old = f.view();
  f.setParent({ ...f.admitted, standing: { ...f.admitted.standing, value: { actorId, stores: [{ id: storeId, published: false }] } } });
  assert.equal(f.view().available, false);
  await f.owner.act(old, "copy");
  assert.equal(f.reads.length, 0);
});

test("public link handoff rejects elapsed owner proof even while workspace remains admitted", async t => {
  const start = Date.now();
  let mono = 0;
  t.mock.timers.enable({ apis: ["Date"], now: start });
  t.mock.method(performance, "now", () => mono);
  const f = fixture(t);
  f.publish(f.admitted);
  const pending = f.owner.act(f.view(), "copy");
  mono = 1001;
  t.mock.timers.setTime(start - 10000);
  f.reads[0].resolve(targetLink, start + 1000);
  await turn();
  for (const handoff of f.handoffs) handoff.resolve("unexpected");
  await pending;
  assert.equal(f.handoffs.length, 0);
  assert.equal(f.view().available, true);
  assert.match(f.view().notice, /تعذّر/);
});

test("replacement Identity receipt retires a pending public link proof even within the same workspace visit", async t => {
  const f = fixture(t);
  const first = { ...f.admitted, visit: {} };
  f.publish(first);
  const retained = f.view();
  const pending = f.owner.act(retained, "copy");
  const session = { ...first.session };
  f.publish({ ...first, session, standing: { ...first.standing, session } });
  const aborted = f.reads[0].signal.aborted;
  f.reads[0].resolve(targetLink);
  await turn();
  for (const handoff of f.handoffs) handoff.resolve("unexpected");
  await pending;
  assert.equal(aborted, true);
  assert.equal(f.handoffs.length, 0);
  assert.equal(f.view().available, true);
  await f.owner.act(retained, "copy");
  assert.equal(f.reads.length, 1);
});
