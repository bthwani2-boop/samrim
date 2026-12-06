import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createCatalogVisit } from "./catalog-visit.ts";

test("draft history remains readable for verified owned offers without a current edit grant", () => {
  const source = readFileSync(new URL("./merchant-private-catalog.tsx", import.meta.url), "utf8");
  assert.match(source, /\{catalogVerified && !visible\.loading \? <>\s*<Pressable accessibilityRole="button"\s*accessibilityLabel=\{[^\n]*\$\{offer\.name\}[^\n]*\}\s*accessibilityState=\{\{ expanded: history\?/u);
  assert.match(source, /\{editingId === offer\.id && offer\.draftEditable \?/u);
});

function fixture() {
  const session = { actorId: "actor-a", role: "merchant", sessionExpiresAt: new Date(Date.now()+120000).toISOString() };
  const admitted = { foreground: true, enabled: true, busy: false, visit: {}, session, standing: { session, value: { actorId: session.actorId, stores: [{id:"store-a"}] } } };
  let state = { ...admitted, foreground: false };
  const listeners = new Set();
  const source = { getSnapshot:()=>state, subscribe(listener){listeners.add(listener);return ()=>listeners.delete(listener);} };
  return { admitted, source, listeners, publish(next){state=next;for(const listener of [...listeners])listener();}, silent(next){state=next;} };
}

test("workspace admission owns catalog operations and synchronous retirement",()=>{
  const f=fixture(), owner=createCatalogVisit("actor-a","store-a");
  const observed=[];
  const off=owner.subscribe(()=>observed.push(owner.getSnapshot()));
  const stop=owner.bindWorkspace(f.source);
  assert.equal(owner.getServerSnapshot(),null);
  assert.equal(owner.getSnapshot(),null);
  assert.throws(()=>owner.bindWorkspace(f.source),/ALREADY_BOUND/);
  f.publish(f.admitted);
  const first=owner.getSnapshot();
  assert.equal(first.revision,1);
  assert.equal(first.current(),true);
  const a=first.request(), b=first.request(), c=first.request();
  c.abort();
  f.publish({...f.admitted});
  assert.equal(owner.getSnapshot(),first);
  f.publish({...f.admitted,foreground:false});
  assert.equal(a.signal.aborted,true);
  assert.equal(b.signal.aborted,true);
  assert.equal(first.current(),false);
  assert.equal(first.request().signal.aborted,true);
  assert.equal(owner.getSnapshot(),null);
  f.publish(f.admitted);
  const second=owner.getSnapshot();
  assert.notEqual(second,first);
  assert.equal(second.revision,2);
  const next=second.request();
  stop();
  assert.equal(next.signal.aborted,true);
  assert.equal(f.listeners.size,0);
  stop();
  f.publish(f.admitted);
  assert.equal(owner.getSnapshot(),null);
  assert.deepEqual(observed,[first,null,second,null]);
  off();
});

test("reject foreign actors, missing stores, busy workspace and expired admission",()=>{
  const f=fixture(), owner=createCatalogVisit("actor-a","store-a");
  const stop=owner.bindWorkspace(f.source);
  for(const invalid of [
    {...f.admitted,busy:true},
    {...f.admitted,enabled:false},
    {...f.admitted,standing:{...f.admitted.standing,value:{actorId:"actor-a",stores:[]}}},
    {...f.admitted,standing:{...f.admitted.standing,value:{actorId:"other",stores:[{id:"store-a"}]}}},
  ]) {
    f.publish(f.admitted);
    const old=owner.getSnapshot(), op=old.request();
    f.publish(invalid);
    assert.equal(owner.getSnapshot(),null);
    assert.equal(op.signal.aborted,true);
  }
  f.publish(f.admitted);
  const old=owner.getSnapshot();
  f.silent({...f.admitted,foreground:false});
  assert.equal(old.current(),false);
  assert.equal(old.request().signal.aborted,true);
  f.publish({...f.admitted,visit:{}});
  assert.notEqual(owner.getSnapshot(),old);
  assert.equal(old.current(),false);
  stop();
  const foreign=createCatalogVisit("other","store-a");
  const stopForeign=foreign.bindWorkspace(f.source);
  assert.equal(foreign.getSnapshot(),null);
  stopForeign();
  const expired={...f.admitted.session,sessionExpiresAt:new Date(Date.now()-1000).toISOString()};
  f.publish({...f.admitted,session:expired,standing:{...f.admitted.standing,session:expired}});
  const stopExpired=owner.bindWorkspace(f.source);
  assert.equal(owner.getSnapshot(),null);
  stopExpired();
});

test("retirement cannot revive a stale visit from a reentrant abort or failed subscription",()=>{
  const f=fixture(), owner=createCatalogVisit("actor-a","store-a");
  f.publish(f.admitted);
  const stop=owner.bindWorkspace(f.source);
  const old=owner.getSnapshot(), a=old.request();
  a.signal.addEventListener("abort",()=>f.publish({...f.admitted,visit:{}}));
  f.publish({...f.admitted,foreground:false});
  assert.equal(old.current(),false);
  assert.equal(owner.getSnapshot().current(),true);
  stop();
  assert.throws(()=>owner.bindWorkspace({...f.source,subscribe(){throw Error("subscribe failed");}}),/subscribe failed/);
  const again=owner.bindWorkspace(f.source);
  assert.equal(owner.getSnapshot().current(),true);
  again();
});

test("unnotified Store withdrawal conceals the old catalog lease at snapshot read",()=>{
  const f=fixture(), owner=createCatalogVisit("actor-a","store-a");
  f.publish(f.admitted);
  const stop=owner.bindWorkspace(f.source);
  try {
    const old=owner.getSnapshot();
    f.silent({...f.admitted,visit:{}});
    assert.equal(owner.getSnapshot(),null);
    assert.equal(old.current(),false);
  } finally { stop(); }
});
