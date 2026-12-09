import assert from "node:assert/strict";
import { test } from "node:test";
import { bindRouteForeground } from "@bthwani/device-readiness/route-foreground";
import { DshPublicError } from "@bthwani/dsh";
import { createPrivatePresentationScope } from "../access/private-presentation-scope.ts";
import { openMultiStoreCheckout } from "./multi-store-checkout-controller.ts";

const actor="customer-a", family="family-a";
const a={storeId:"store-a",storeName:"A",lineCount:1,cartVersion:1};
const b={...a,storeId:"store-b",storeName:"B"};
const choice={storeId:a.storeId,actorId:actor,checkoutId:"checkout-a",operationId:"operation-a",cartVersion:1};
const receipt=(carts=[a],nextCursor=a.storeId,expiresAt=Date.now()+100000,fam=family,who=actor)=>({value:{actorId:who,carts,nextCursor},expiresAt,familyId:fam});
function deferred(){let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};}
async function flush(){for(let i=0;i<16;i++)await Promise.resolve();}
function fixture(t,overrides={},initial="active"){
  t.mock.timers.enable({apis:["Date","setTimeout","setInterval"],now:1000});
  t.mock.method(performance,"now",()=>Date.now()-1000);
  const handlers=new Map(),views=[],visits=[],calls=[];
  const native={currentState:initial,addEventListener(name,fn){handlers.set(name,fn);return {remove:()=>handlers.delete(name)};},
    emit(name,value){if(name==="change")this.currentState=value;handlers.get(name)?.(value);}};
  const transport={
    list:async(signal,after,who,fam)=>{calls.push(["list",after,who,fam,signal]);return after?receipt([b],undefined):receipt();},
    verify:async(signal,who,fam)=>{calls.push(["verify",who,fam,signal]);return {actorId:who,familyId:fam,role:"customer",sessionExpiresAt:new Date(Date.now()+100000).toISOString()};},
    ...overrides,
  };
  const close=bindRouteForeground("android",native,visible=>{
    const owner=createPrivatePresentationScope(visible,scope=>{
      const visit=openMultiStoreCheckout(scope,transport,view=>views.push(view));
      visits.push(visit);return visit.dispose;
    });
    return {sync:owner.sync,hide:owner.hide,stop:owner.dispose};
  });
  t.after(close);
  return {native,calls,visits,get visit(){return visits.at(-1);},get view(){return views.at(-1);}};
}
test("directory cannot dispatch before foreground admission and late read is discarded on blur",async t=>{
  const pending=deferred(),signals=[];
  const f=fixture(t,{list:async(signal)=>{signals.push(signal);return signals.length===1?pending.promise:receipt();}},"background");
  assert.equal(signals.length,0);
  f.native.emit("change","active");
  assert.equal(signals.length,1);
  f.native.emit("blur");
  assert.equal(signals[0].aborted,true);
  pending.resolve(receipt());
  await flush();
  assert.equal(f.view.state.kind,"hidden");
  t.mock.timers.tick(30000);
  assert.equal(signals.length,1);
  f.native.emit("focus");
  await flush();
  assert.equal(signals.length,2);
  assert.equal(f.view.state.kind,"ready");
});
test("pagination retains exact family and selected receipts, fences old child callbacks",async t=>{
  const f=fixture(t);
  await flush();
  const original=f.view.state,scope=f.visit.pageScope(original);
  assert.equal(scope.admitExpiry(90000),true);
  f.visit.select(original,new Map([[a.storeId,choice]]));
  f.visit.next(original);
  assert.equal(scope.isCurrent(),false);
  assert.equal(scope.admitExpiry(50000),false);
  f.visit.select(original,new Map());
  f.visit.signedOut(original);
  await flush();
  assert.deepEqual(f.calls[1].slice(0,4),["list",a.storeId,actor,family]);
  assert.deepEqual(f.view.state.page.carts,[b]);
  assert.notEqual(f.view.state.generation,original.generation);
  assert.equal(f.view.selected.get(a.storeId),choice);
  f.visit.restart(f.view.state);
  await flush();
  assert.deepEqual(f.calls[2].slice(0,4),["list",undefined,actor,family]);
  assert.equal(f.view.selected.size,1);
});
test("a later page cannot extend the earliest admitted child receipt",async t=>{
  const f=fixture(t);
  await flush();
  const original=f.view.state,scope=f.visit.pageScope(original);
  assert.equal(scope.admitExpiry(1500),true);
  f.visit.select(original,new Map([[a.storeId,choice]]));
  f.visit.next(original);
  await flush();
  assert.equal(f.view.selected.size,1);
  const current=f.visit.pageScope(f.view.state);
  t.mock.timers.tick(500);
  await flush();
  assert.equal(current.isCurrent(),false);
  assert.equal(f.visits.length,2);
  assert.equal(f.view.selected.size,0);
  assert.deepEqual(f.view.state.page.carts,[a]);
});
test("page retry preserves selection and exact cursor without opening a new scope",async t=>{
  let failures=0,reopened=0;
  const calls=[];
  const f=fixture(t,{list:async(_signal,after,who,fam)=>{
    calls.push([after,who,fam]);
    if(after && failures++===0)throw new DshPublicError(503,"OWNER_UNAVAILABLE");
    return after?receipt([b],undefined):receipt();
  }});
  await flush();
  f.visit.select(f.view.state,new Map([[a.storeId,choice]]));
  f.visit.next(f.view.state);
  await flush();
  const failed=f.view.state;
  assert.equal(failed.kind,"unavailable");
  f.visit.retry(failed,()=>{reopened++;});
  await flush();
  assert.equal(reopened,0);
  assert.deepEqual(calls.slice(1),[[a.storeId,actor,family],[a.storeId,actor,family]]);
  assert.equal(f.view.selected.size,1);
  f.visit.retry(failed,()=>{reopened++;});
  assert.equal(reopened,0);
});
test("foreign family on pagination clears private selection and retires the entry",async t=>{
  const f=fixture(t,{list:async(_signal,after)=>after?receipt([b],undefined,Date.now()+100000,"replacement"):receipt()});
  await flush();
  f.visit.select(f.view.state,new Map([[a.storeId,choice]]));
  f.visit.next(f.view.state);
  await flush();
  assert.equal(f.view.state.kind,"signed-out");
  assert.equal(f.view.selected.size,0);
});
test("periodic verification is single flight, rejects replacement, and clears selected receipts",async t=>{
  const pending=deferred(),signals=[];
  const f=fixture(t,{verify:async(signal)=>{signals.push(signal);return pending.promise;}});
  await flush();
  f.visit.select(f.view.state,new Map([[a.storeId,choice]]));
  t.mock.timers.tick(15000);await flush();
  t.mock.timers.tick(15000);await flush();
  assert.equal(signals.length,1);
  pending.resolve({actorId:actor,familyId:"replacement",role:"customer",sessionExpiresAt:new Date(Date.now()+100000).toISOString()});
  await flush();
  assert.equal(f.view.state.kind,"signed-out");
  assert.equal(f.view.selected.size,0);
  assert.equal(signals[0].aborted,true);
});
test("verification failure requires fresh entry; stale callbacks cannot restart it",async t=>{
  let reopened=0;
  const f=fixture(t,{verify:async()=>{throw new DshPublicError(503,"OWNER_UNAVAILABLE");}});
  await flush();
  const old=f.view.state;
  f.visit.select(old,new Map([[a.storeId,choice]]));
  t.mock.timers.tick(15000);await flush();
  assert.equal(f.view.state.kind,"unavailable");
  assert.equal(f.view.selected.size,0);
  f.visit.retry(old,()=>{reopened++;});
  assert.equal(reopened,0);
  f.visit.retry(f.view.state,()=>{reopened++;});
  assert.equal(reopened,1);
  f.native.emit("blur");
  f.visit.retry(f.view.state,()=>{reopened++;});
  assert.equal(reopened,1);
});
test("native undefined family is explicit, and foreign receipts cannot be selected",async t=>{
  const f=fixture(t,{list:async()=>({...receipt(),familyId:undefined})});
  await flush();
  assert.equal(f.view.state.familyId,undefined);
  const state=f.view.state;
  f.visit.select(state,new Map([[a.storeId,{...choice,actorId:"foreign"}]]));
  assert.equal(f.view.selected.size,0);
  f.visit.select(state,new Map([[b.storeId,choice]]));
  assert.equal(f.view.selected.size,0);
  f.visit.select(state,new Map([[a.storeId,choice]]));
  assert.equal(f.view.selected.size,1);
  t.mock.timers.tick(15000);await flush();
  assert.deepEqual(f.calls[0].slice(0,3),["verify",actor,undefined]);
  assert.equal(f.view.state.kind,"ready");
});

test("a ready publication can immediately navigate and its settlement cannot release the successor read",async t=>{
  const pending=deferred(),calls=[],views=[];
  let visit;
  visit=openMultiStoreCheckout({isCurrent:()=>true,admitExpiry:()=>true},{
    list:async(_signal,after,who,fam)=>{
      calls.push([after,who,fam]);
      return after?pending.promise:receipt();
    },
    verify:async()=>{throw Error("not due");},
  },view=>{
    views.push(view);
    if(view.state.kind==="ready"&&!view.state.after)visit.next(view.state);
  });
  t.after(visit.dispose);
  await flush();
  assert.deepEqual(calls,[[undefined,undefined,undefined],[a.storeId,actor,family]]);
  assert.equal(views.at(-1).state.kind,"loading");
  pending.resolve(receipt([b],undefined));
  await flush();
  assert.deepEqual(views.at(-1).state.page.carts,[b]);
});

test("a refusal publication can immediately retry the same cursor without losing its read",async t=>{
  const calls=[],views=[];
  let visit;
  visit=openMultiStoreCheckout({isCurrent:()=>true,admitExpiry:()=>true},{
    list:async(_signal,after,who,fam)=>{
      calls.push([after,who,fam]);
      if(calls.length===1)throw new DshPublicError(503,"OWNER_UNAVAILABLE");
      return receipt();
    },
    verify:async()=>{throw Error("not due");},
  },view=>{
    views.push(view);
    if(view.state.kind==="unavailable")visit.retry(view.state,()=>assert.fail("unexpected reopen"));
  });
  t.after(visit.dispose);
  await flush();
  assert.deepEqual(calls,[[undefined,undefined,undefined],[undefined,undefined,undefined]]);
  assert.equal(views.at(-1).state.kind,"ready");
});

test("retirement publishes withdrawal before an abort observer can open a successor visit",async t=>{
  const pending=deferred(),views=[];
  let owner;
  let reads=0;
  owner=createPrivatePresentationScope(()=>true,scope=>{
    const visit=openMultiStoreCheckout(scope,{
      list:async(signal)=>{
        if(++reads===1){
          signal.addEventListener("abort",()=>owner.sync(),{once:true});
          return pending.promise;
        }
        return receipt([b],undefined);
      },
      verify:async()=>{throw Error("not due");},
    },view=>views.push(view));
    return visit.dispose;
  });
  t.after(()=>owner.dispose());
  owner.sync();
  owner.hide();
  assert.equal(reads,2);
  assert.equal(views.at(-1).state.kind,"loading");
  pending.resolve(receipt());
  await flush();
  assert.deepEqual(views.at(-1).state.page.carts,[b]);
});

test("selection projection is detached, and a later page cannot introduce an unseen store",async t=>{
  const f=fixture(t);
  await flush();
  const first=f.view.state;
  f.visit.select(first,new Map([[a.storeId,choice]]));
  f.view.selected.clear();
  f.visit.next(first);
  await flush();
  assert.equal(f.view.selected.get(a.storeId),choice);
  const current=f.view.state;
  const unseen={...choice,storeId:"unseen"};
  f.visit.select(current,new Map([[a.storeId,choice],[unseen.storeId,unseen]]));
  assert.equal(f.view.selected.size,1);
  const second={...choice,storeId:b.storeId};
  f.visit.select(current,new Map([[a.storeId,choice],[b.storeId,second]]));
  assert.equal(f.view.selected.size,2);
});
