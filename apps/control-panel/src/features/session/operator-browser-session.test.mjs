import assert from "node:assert/strict";
import test from "node:test";
import { identityDevelopmentBrowserOrigin } from "@bthwani/identity";
import { browserLocation, currentSession, json, replacementFamilyId, session } from "../../../tests/operator-browser-fixture.mjs";
import { endOperatorBrowserSession, notifyOperatorSessionChanged, readOperatorBrowserAccess, subscribeOperatorSessionChanged } from "./operator-browser-session.ts";

const sessionLock = "bthwani-operator-session";
test("native session notifications recognize only the change signal and close their channels", { timeout: 5000 }, async t => {
  const NativeChannel = globalThis.BroadcastChannel;
  const channels = [];
  const closed = new Set();
  class ObservedChannel extends NativeChannel {
    constructor(name) {
      super(name);
      channels.push(this);
    }
    close() {
      closed.add(this);
      super.close();
    }
  }
  globalThis.BroadcastChannel = ObservedChannel;
  t.after(() => {
    for (const channel of channels) channel.close();
    globalThis.BroadcastChannel = NativeChannel;
  });
  let changes = 0;
  const unsubscribe = subscribeOperatorSessionChanged(() => { changes++; });
  const receiver = channels[0];
  assert.equal(receiver.name, sessionLock);
  const sender = new NativeChannel(sessionLock);
  t.after(() => sender.close());
  const receive = () => new Promise(resolve => receiver.addEventListener("message", event => resolve(event.data), { once: true }));
  for (const invalid of [null, { changed: true }, "CHANGED"]) {
    const delivered = receive();
    sender.postMessage(invalid);
    assert.deepEqual(await delivered, invalid);
    assert.equal(changes, 0);
  }
  const delivered = receive();
  notifyOperatorSessionChanged();
  assert.equal(await delivered, "changed");
  assert.equal(changes, 1);
  assert.equal(channels.length, 2);
  assert.ok(closed.has(channels[1]), "one-shot sender must close");
  unsubscribe();
  assert.ok(closed.has(receiver), "subscription must close");
});

test("missing or unavailable broadcast support cannot turn an advisory notification into a failure", t => {
  const original = globalThis.BroadcastChannel;
  t.after(() => { globalThis.BroadcastChannel = original; });
  for (const replacement of [undefined, class {
    constructor() { throw new Error("channel unavailable"); }
  }]) {
    globalThis.BroadcastChannel = replacement;
    assert.doesNotThrow(() => notifyOperatorSessionChanged());
    const unsubscribe = subscribeOperatorSessionChanged(() => assert.fail("unexpected notification"));
    assert.doesNotThrow(unsubscribe);
  }
});


function owner(t, bound = session()) {
  browserLocation(t);
  let current=bound, revokeReply, currentReply, accessReply, count=0;
  const calls=[];
  t.mock.method(globalThis,"fetch",async (raw,init)=>{
    const url=String(raw);
    assert.equal(init.credentials,"include");
    assert.equal(init.redirect,"error");
    assert.ok((await navigator.locks.query()).held.some(lock=>lock.name==="bthwani.operator.session"));
    calls.push({url,method:init.method,context:init.headers["X-Session-Context"]});
    if(url===identityDevelopmentBrowserOrigin+"/v1/browser/sessions/current"){
      if(init.method==="DELETE"){
        assert.equal(init.headers["X-Session-Context"],"operator:"+bound.actorId+":"+bound.familyId);
        if(revokeReply)return revokeReply();
        current=null;return new Response(null,{status:204,headers:{"Cache-Control":"no-store"}});
      }
      assert.equal(init.method,"GET");count++;
      if(currentReply)return currentReply();
      return json(current?currentSession(current):{enabled:true,session:null,familyId:null,renewalRequired:false});
    }
    assert.equal(url,identityDevelopmentBrowserOrigin+"/v1/browser/operators/me/access");
    assert.equal(init.method,"GET");assert.equal(init.headers["X-Session-Context"],"operator:"+bound.actorId+":"+bound.familyId);
    if(accessReply)return accessReply();
    const {familyId,...session}=bound;
    return json({session,familyId,grants:["finance"],originalOperator:false});
  });
  return {bound,calls,get count(){return count},set(v){current=v},revoke(fn){revokeReply=fn},observe(fn){currentReply=fn},access(fn){accessReply=fn}};
}
test("access reads use the native Identity lock and family constraint",async t=>{
  const o=owner(t);
  const verified=await readOperatorBrowserAccess(AbortSignal.timeout(5000));
  assert.deepEqual(verified,{session:o.bound,grants:["finance"],originalOperator:false});
  assert.deepEqual(o.calls.map(x=>x.method),["GET","GET"]);
  o.set({...o.bound,familyId:replacementFamilyId});
  await assert.rejects(readOperatorBrowserAccess(AbortSignal.timeout(5000),o.bound),{code:"SESSION_CONTEXT_CHANGED"});
  assert.equal(o.calls.length,3);
});
test("logout requires settled revocation and independent guest readback",async t=>{
  const o=owner(t);
  o.revoke(()=>{throw Error("lost response")});
  assert.equal(await endOperatorBrowserSession(o.bound),"unconfirmed");
  assert.deepEqual(o.calls.map(x=>x.method),["GET","GET","DELETE"]);
  o.revoke(()=>new Response(null,{status:204,headers:{"Cache-Control":"no-store"}}));
  assert.equal(await endOperatorBrowserSession(o.bound),"unconfirmed","204 alone cannot prove logout");
  o.revoke(null);
  assert.equal(await endOperatorBrowserSession(o.bound),"settled");
  const before=o.calls.length;
  assert.equal(await endOperatorBrowserSession(o.bound),"settled","already guest is readback proof");
  assert.equal(o.calls.length,before+1);
});
test("logout never revokes a replacement actor or family",async t=>{
  const o=owner(t);
  for(const replacement of [{...o.bound,actorId:"operator-b"},{...o.bound,familyId:replacementFamilyId}]){
    o.set(replacement);assert.equal(await endOperatorBrowserSession(o.bound),"unconfirmed");
  }
  assert.deepEqual(o.calls.map(x=>x.method),["GET","GET"]);
});
test("ambiguous or stale session receipts never settle logout or dispatch revocation",async t=>{
  const o=owner(t);
  const valid=currentSession(o.bound);
  const headers={"Content-Type":"application/json","Cache-Control":"no-store"};
  const cases=[
    ()=>new Response('{"error":"OTHER","error":"UNAUTHORIZED"}',{status:401,headers}),
    ()=>json({error:"UNAUTHORIZED",extra:true},401),
    ()=>Response.json({error:"UNAUTHORIZED"},{status:401}),
    ()=>json({...valid,session:{...valid.session,sessionExpiresAt:"2000-01-01T00:00:00Z"}}),
    ()=>json({...valid,session:{...valid.session,actorId:" "}}),
    ()=>json({...valid,extra:true}),()=>json({...valid,familyId:"invalid"}),
    ()=>Response.json(valid,{headers:{"Cache-Control":'public, x="a, no-store, b"'}}),
  ];
  for(const candidate of cases){
    o.observe(candidate);const before=o.calls.length;assert.equal(await endOperatorBrowserSession(o.bound),"unconfirmed");assert.equal(o.calls.length,before+1);
  }
});
test("access rejects malformed grants and unavailable or stale owner evidence",async t=>{
  const o=owner(t);const {familyId,...session}=o.bound;
  for(const patch of [{grants:["finance","finance"]},{grants:["unknown"]}, ...[null,42,{},"","admin","Operations","hr "].map(value=>({grants:[value]})),{originalOperator:null},{extra:true},{familyId:replacementFamilyId}]){
    o.access(()=>json({session,familyId,grants:["finance"],originalOperator:false,...patch}));
    await assert.rejects(readOperatorBrowserAccess(AbortSignal.timeout(5000),o.bound));
  }
  o.access(null);o.observe(()=>json({error:"OWNER_UNAVAILABLE"},503));
  await assert.rejects(readOperatorBrowserAccess(AbortSignal.timeout(5000)));
  o.observe(null);o.set(null);assert.equal(await readOperatorBrowserAccess(AbortSignal.timeout(5000)),null);
});
test("logout receipt must be private, empty and unambiguous",async t=>{
  const o=owner(t);const headers={"Cache-Control":"no-store"};
  for(const receipt of [()=>new Response(null,{status:204}),()=>new Response(null,{status:204,headers:{...headers,"Content-Length":"1"}}),()=>new Response(null,{status:204,headers:{...headers,"Transfer-Encoding":"chunked"}})]){
    o.revoke(receipt);assert.equal(await endOperatorBrowserSession(o.bound),"unconfirmed");
  }
  o.revoke(null);assert.equal(await endOperatorBrowserSession(o.bound),"settled");
});
test("unsupported browser locking and foreign origin refuse dispatch",async t=>{
  const o=owner(t);const old=Object.getOwnPropertyDescriptor(globalThis,"navigator");
  Object.defineProperty(globalThis,"navigator",{configurable:true,value:{}});
  try{await assert.rejects(readOperatorBrowserAccess(AbortSignal.timeout(5000)));assert.equal(o.calls.length,0)}
  finally{Object.defineProperty(globalThis,"navigator",old)}
  Object.defineProperty(globalThis,"location",{configurable:true,value:{origin:"http://127.0.0.1:13000"}});
  await assert.rejects(readOperatorBrowserAccess(AbortSignal.timeout(5000)));assert.equal(o.calls.length,0);
});
