import assert from "node:assert/strict";
import { test } from "node:test";
import { withNativeRecoveryLock } from "@bthwani/recovery-lock";
import { recoveryHash, runMutationRecovery, withRecoveryJournal } from "./mutation-recovery.ts";

function fixture() {
  let value = null, tail = Promise.resolve();
  const writes = [];
  const port = {
    read: async () => value,
    write: async (_key, next) => { writes.push(next); value = next; },
    remove: async () => { writes.push(null); value = null; },
    lock: (_key, action, signal) => {
      const result = tail.then(() => { signal.throwIfAborted(); return action(); });
      tail = result.then(() => undefined, () => undefined);
      return result;
    },
  };
  return { port, writes, read: () => value, replace: next => { value = next; } };
}
const live = () => new AbortController().signal;
const journal = (port, signal, action) => withRecoveryJournal(port, "scope", signal, () => signal.throwIfAborted(), action);

test("one locked journal verifies creation, replacement and removal against the same generation", async () => {
  const f = fixture();
  await journal(f.port, live(), async j => {
    assert.equal(j.original, null);
    await j.replace("pending");
    await j.replace("settled");
    await j.replace(null);
  });
  assert.deepEqual(f.writes, ["pending", "settled", null]);
  assert.equal(f.read(), null);
});

test("an unexpected generation cannot be overwritten or cleared; a failed visit cannot retry", async () => {
  const f = fixture();
  f.replace("original");
  await assert.rejects(journal(f.port, live(), async j => {
    assert.equal(j.original, "original");
    f.replace("successor");
    await assert.rejects(j.replace(null), /STORAGE_UNVERIFIED/);
    f.replace("original");
    await assert.rejects(j.replace("new"), /STORAGE_UNVERIFIED/);
  }), /STORAGE_UNVERIFIED/);
  assert.deepEqual(f.writes, []);
  assert.equal(f.read(), "original");
});

test("lost storage acknowledgement never admits a second transition in the same visit", async () => {
  const f = fixture();
  const write = f.port.write;
  f.port.write = async (...args) => { await write(...args); throw Error("lost result"); };
  await assert.rejects(journal(f.port, live(), async j => {
    await assert.rejects(j.replace("pending"), /lost result/);
    await assert.rejects(j.replace("different"), /STORAGE_UNVERIFIED/);
  }), /lost result/);
  assert.deepEqual(f.writes, ["pending"]);
  assert.equal(f.read(), "pending");
  await journal(f.port, live(), async j => assert.equal(j.original, "pending"));
});

test("silent storage write and removal are rejected by readback", async () => {
  const f = fixture();
  f.port.write = async () => {};
  await assert.rejects(journal(f.port, live(), j => j.replace("pending")), /STORAGE_UNVERIFIED/);
  f.replace("pending");
  f.port.remove = async () => {};
  await assert.rejects(journal(f.port, live(), j => j.replace(null)), /STORAGE_UNVERIFIED/);
  assert.equal(f.read(), "pending");
});

test("abort withdraws caller but keeps the actual lock until storage settles", async () => {
  const f = fixture();
  let release, started;
  const pending = new Promise(resolve => { release = resolve; });
  const entered = new Promise(resolve => { started = resolve; });
  const write = f.port.write;
  f.port.write = async (...args) => { started(); await pending; await write(...args); };
  const caller = new AbortController();
  const first = runMutationRecovery(caller.signal, ({ signal, check }) =>
    withRecoveryJournal(f.port, "scope", signal, check, async j => {
      await j.replace("pending");
      assert.fail("retired attempt reached dispatch");
    }));
  await entered;
  caller.abort();
  assert.deepEqual(await first, { kind: "unavailable" });
  const successor = journal(f.port, live(), async j => j.original);
  assert.equal(await Promise.race([successor, new Promise(resolve => setImmediate(() => resolve("locked")))]), "locked");
  release();
  assert.equal(await successor, "pending");
});

test("a retired journal cannot mutate its successor", async () => {
  const f = fixture();
  let old;
  await journal(f.port, live(), async j => { old = j; await j.replace("original"); });
  await journal(f.port, live(), j => j.replace("successor"));
  await assert.rejects(old.replace(null), /STORAGE_UNVERIFIED/);
  assert.equal(f.read(), "successor");
});


test("native Customer queued cancellation returns before a held journal settles", async () => {
  const key = "customer:journal:fixture";
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let raw = null, reads = 0;
  const port = {
    read: async () => { reads++; return raw; },
    write: async (_key, value) => { raw = value; },
    remove: async () => { raw = null; },
    lock: (key, action, signal) => withNativeRecoveryLock("android", key, signal, action),
  };
  const held = withRecoveryJournal(port, key, live(), () => {}, async journal => {
    await journal.replace("pending");
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  const controller = new AbortController();
  const observedReads = reads;
  const cancelled = withRecoveryJournal(port, key, controller.signal, () => controller.signal.throwIfAborted(),
    async () => assert.fail("cancelled journal executed"));
  const rejected = cancelled.then(() => "accepted", error => error);
  controller.abort();
  let ran = false;
  const successor = withRecoveryJournal(port, key, live(), () => {}, async journal => { ran = true; return journal.original; });
  try {
    assert.equal(await Promise.race([rejected, new Promise(resolve => setImmediate(() => resolve("pending")))]), controller.signal.reason);
    assert.equal(reads, observedReads);
    assert.equal(raw, "pending");
    assert.equal(await withNativeRecoveryLock("android", key + ":other", live(), async () => 4), 4);
    assert.equal(ran, false);
  } finally {
    release.resolve();
    await Promise.all([held, rejected, successor]);
  }
  assert.equal(await successor, "pending");
  for (const platform of ["unknown", "web"]) {
    await assert.rejects(withNativeRecoveryLock(platform, key, live(), async () => assert.fail("unexpected action")), /MUTATION_RECOVERY_LOCK_UNAVAILABLE/);
  }
});

test("a later receipt cannot extend the earliest admitted evidence deadline", async t => {
  const start = Date.parse("2026-12-01T00:00:00Z");
  t.mock.timers.enable({apis:["Date"], now:start});
  let mono = 0;
  t.mock.method(performance,"now",()=>mono);
  const result = await runMutationRecovery(live(), async ({admit}) => {
    admit({kind:"not-found",expiresAt:start+1000});
    mono = 100;
    return {kind:"recorded",expiresAt:start+5000};
  });
  assert.deepEqual(result,{kind:"recorded",expiresAt:start+1000});
});

test("elapsed earlier evidence cannot authorize dispatch even after wall-clock rollback", async t => {
  const start = Date.parse("2026-12-01T00:00:00Z");
  t.mock.timers.enable({apis:["Date"], now:start});
  let mono = 0, writes = 0;
  t.mock.method(performance,"now",()=>mono);
  const result = await runMutationRecovery(live(), async ({admit,dispatch}) => {
    admit({kind:"not-found",expiresAt:start+1000});
    mono = 1001;
    t.mock.timers.setTime(start-10000);
    dispatch();
    writes++;
    return {kind:"recorded",expiresAt:start+5000};
  });
  assert.deepEqual(result,{kind:"unavailable"});
  assert.equal(writes,0);
});

test("the earliest admitted expiry retires a stalled dependency without releasing its journal lock", async t => {
  const start = Date.parse("2026-12-01T00:00:00Z");
  t.mock.timers.enable({apis:["Date","setTimeout"], now:start});
  let mono = 0;
  t.mock.method(performance,"now",()=>mono);
  const f=fixture(), entered=Promise.withResolvers(), release=Promise.withResolvers();
  const pending=runMutationRecovery(live(), ({signal,check,admit,dispatch})=>
    withRecoveryJournal(f.port,"scope",signal,check,async j=>{
      admit({kind:"not-found",expiresAt:start+1000});
      entered.resolve();
      await release.promise;
      dispatch();
      await j.replace("late");
      return {kind:"recorded",expiresAt:start+5000};
    }));
  await entered.promise;
  mono=1000;
  t.mock.timers.tick(1000);
  const result=await Promise.race([pending,new Promise(resolve=>setImmediate(()=>resolve("still waiting")))]);
  let successor;
  try {
    assert.deepEqual(result,{kind:"unavailable"});
    successor=journal(f.port,live(),async j=>j.original);
    assert.equal(await Promise.race([successor,new Promise(resolve=>setImmediate(()=>resolve("locked")))]),"locked");
  } finally {release.resolve();}
  await pending;
  assert.equal(await successor,null);
  assert.deepEqual(f.writes,[]);
});

test("a callback returning early never releases a durable journal transition", async () => {
  const f = fixture(), entered = Promise.withResolvers(), release = Promise.withResolvers();
  const write = f.port.write;
  f.port.write = async (...args) => { entered.resolve(); await release.promise; await write(...args); };
  let transition;
  const first = journal(f.port, live(), async j => {
    transition = j.replace("pending");
    void transition.catch(() => undefined);
    await entered.promise;
  });
  const result = first.then(() => "accepted", () => "rejected");
  await entered.promise;
  const successor = journal(f.port, live(), async j => j.original);
  try {
    assert.equal(await Promise.race([successor, new Promise(resolve => setImmediate(() => resolve("locked")))]), "locked");
    assert.equal(await Promise.race([result, new Promise(resolve => setImmediate(() => resolve("held")))]), "held");
  } finally {
    release.resolve();
    await result;
    await transition.catch(() => undefined);
    await successor;
  }
  assert.equal(await result, "rejected");
  assert.equal(await successor, "pending");
});

test("overlapping transitions poison a visit without releasing its durable writer", async () => {
  const f = fixture(), entered = Promise.withResolvers(), release = Promise.withResolvers();
  const write = f.port.write;
  f.port.write = async (...args) => { entered.resolve(); await release.promise; await write(...args); };
  await assert.rejects(journal(f.port, live(), async j => {
    const pending = j.replace("first");
    const rejected = assert.rejects(pending, /STORAGE_UNVERIFIED/);
    await entered.promise;
    try { await assert.rejects(j.replace("second"), /STORAGE_UNVERIFIED/); }
    finally { release.resolve(); }
    await rejected;
    await assert.rejects(j.replace("third"), /STORAGE_UNVERIFIED/);
  }), /STORAGE_UNVERIFIED/);
  assert.deepEqual(f.writes, ["first"]);
});

test("reentrant recovery read cannot claim a competing generation or release the writer", async () => {
  const f = fixture();
  const read = f.port.read;
  let admitted, inner, entered = false;
  f.port.read = async key => {
    if (admitted && !entered) {
      entered = true;
      inner = admitted.replace("competing");
      void inner.catch(() => undefined);
    }
    return read(key);
  };
  await assert.rejects(journal(f.port, live(), async j => {
    admitted = j;
    await assert.rejects(j.replace("original"), /STORAGE_UNVERIFIED/);
    await assert.rejects(inner, /STORAGE_UNVERIFIED/);
    await assert.rejects(j.replace("third"), /STORAGE_UNVERIFIED/);
  }), /STORAGE_UNVERIFIED/);
  assert.deepEqual(f.writes, []);
  assert.equal(f.read(), null);
});

test("recovery scope digests are primitive exact hexadecimal strings", async () => {
  let coerced = 0;
  for (const invalid of [null, 42, new String("a".repeat(64)), {
    length: 64, toString() { coerced++; return "a".repeat(64); },
  }, "a".repeat(63) + "\n", "A".repeat(64)]) {
    await assert.rejects(recoveryHash({ digest: async () => invalid }, "scope"), /MUTATION_RECOVERY_INVALID/);
  }
  assert.equal(coerced, 0);
  assert.equal(await recoveryHash({ digest: async () => "a".repeat(64) }, "scope"), "a".repeat(64));
});
