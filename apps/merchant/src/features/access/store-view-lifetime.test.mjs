import assert from "node:assert/strict";
import { test } from "node:test";
import { createMerchantStoreViewLifetime } from "./store-view-lifetime.ts";

function fixture() {
  const session = { actorId: "actor-a", role: "merchant", sessionExpiresAt: new Date(Date.now()+120000).toISOString() };
  const admitted = { foreground: true, enabled: true, busy: false, visit: {}, session, standing: { session, value: { actorId: session.actorId, stores: [{id:"store-a"}] } } };
  let state = { ...admitted, foreground: false };
  const listeners = new Set();
  const source = { getSnapshot:()=>state, subscribe(listener){listeners.add(listener);return ()=>listeners.delete(listener);} };
  return { admitted, source, listeners, publish(next){state=next;for(const listener of [...listeners])listener();}, silent(next){state=next;} };
}

test("workspace admission owns Store view operations and synchronous retirement",()=>{
  const f=fixture(), owner=createMerchantStoreViewLifetime("actor-a","store-a");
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
  const f=fixture(), owner=createMerchantStoreViewLifetime("actor-a","store-a");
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
  const foreign=createMerchantStoreViewLifetime("other","store-a");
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
  const f=fixture(), owner=createMerchantStoreViewLifetime("actor-a","store-a");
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

test("unnotified Store withdrawal conceals the old Store view lease at snapshot read",()=>{
  const f=fixture(), owner=createMerchantStoreViewLifetime("actor-a","store-a");
  f.publish(f.admitted);
  const stop=owner.bindWorkspace(f.source);
  try {
    const old=owner.getSnapshot();
    f.silent({...f.admitted,visit:{}});
    assert.equal(owner.getSnapshot(),null);
    assert.equal(old.current(),false);
  } finally { stop(); }
});

test("same-lease Store changes notify consumers and silent withdrawal is visible at read time", () => {
  const f = fixture(), owner = createMerchantStoreViewLifetime("actor-a", "store-a");
  f.publish(f.admitted);
  const stop = owner.bindWorkspace(f.source);
  const lease = owner.getSnapshot();
  let notices = 0;
  const off = owner.subscribe(() => notices++);
  const changed = { ...f.admitted, standing: { ...f.admitted.standing,
    value: { actorId: "actor-a", stores: [{ id: "store-a", published: false }] } } };
  f.publish(changed);
  assert.equal(owner.getSnapshot(), lease);
  assert.equal(lease.store().published, false);
  assert.equal(notices, 1);
  f.silent({ ...changed, foreground: false });
  assert.equal(lease.store(), null);
  off(); stop();
});

test("feature reconciliation belongs to the Store lifetime across binding, retirement and rebind", () => {
  const f = fixture();
  const observed = [];
  const owner = createMerchantStoreViewLifetime("actor-a", "store-a", { changed: () => observed.push(owner.getSnapshot()) });
  f.publish(f.admitted);
  const stop = owner.bindWorkspace(f.source);
  const first = owner.getSnapshot();
  assert.deepEqual(observed, [first]);
  const request = first.request();
  assert.throws(() => owner.bindWorkspace(f.source), /ALREADY_BOUND/);
  f.publish({ ...f.admitted, foreground: false });
  assert.equal(request.signal.aborted, true);
  assert.deepEqual(observed, [first, null]);
  f.publish(f.admitted);
  const second = owner.getSnapshot();
  stop();
  assert.deepEqual(observed, [first, null, second, null]);
  assert.equal(f.listeners.size, 0);
  assert.throws(() => owner.bindWorkspace({ ...f.source, subscribe() { throw Error("subscribe failed"); } }), /subscribe failed/);
  const again = owner.bindWorkspace(f.source);
  const third = owner.getSnapshot();
  assert.deepEqual(observed, [first, null, second, null, third]);
  again();
  assert.deepEqual(observed, [first, null, second, null, third, null]);
});

test("Store read lifetime owns replacement, reentrant retirement, and same-visit updates", async () => {
  const f = fixture(), reads = [], concealed = [];
  const owner = createMerchantStoreViewLifetime("actor-a", "store-a", {
    read: {
      async load(visit, request, notice) {
        assert.equal(owner.currentRead(request), true);
        reads.push({ visit, request, notice });
      },
      conceal() { concealed.push(owner.getRead()); },
    },
  });
  const stop = owner.bindWorkspace(f.source);
  try {
    assert.equal(owner.getRead(), null);
    f.publish(f.admitted);
    const initial = reads[0];
    assert.equal(owner.getRead(), initial.request);
    f.publish({ ...f.admitted, standing: { ...f.admitted.standing, value: {
      actorId: "actor-a", stores: [{ id: "store-a", published: true }],
    } } });
    assert.equal(reads.length, 1);
    await owner.reload("refresh");
    const refreshed = reads[1];
    assert.equal(initial.request.signal.aborted, true);
    assert.equal(refreshed.visit, initial.visit);
    assert.equal(refreshed.notice, "refresh");
    refreshed.request.signal.addEventListener("abort", () => f.publish({ ...f.admitted, visit: {} }));
    await owner.reload("retired-reload");
    assert.equal(reads.length, 3);
    assert.notEqual(reads[2].visit, initial.visit);
    assert.equal(reads[2].notice, "");
    assert.equal(owner.getRead(), reads[2].request);
    assert.equal(owner.currentRead(refreshed.request), false);
    f.publish({ ...f.admitted, foreground: false });
    assert.equal(reads[2].request.signal.aborted, true);
    assert.equal(owner.getRead(), null);
    assert.ok(concealed.length >= 1);
    assert.ok(concealed.every(value => value === null));
    await owner.reload();
    assert.equal(reads.length, 3);
  } finally { stop(); }
});
