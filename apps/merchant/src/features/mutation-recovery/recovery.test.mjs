import assert from "node:assert/strict";
import { test } from "node:test";
import { withNativeRecoveryLock } from "@bthwani/recovery-lock";
import { withMerchantCommandJournal } from "./command-journal.ts";

const deferred = () => Promise.withResolvers();

test("same native recovery key excludes concurrent actions, including a queued action after rejection", async () => {
  const entered = deferred();
  const release = deferred();
  const failure = new Error("synthetic recovery rejection");
  const events = [];
  const first = withNativeRecoveryLock("android", "registration:synthetic", undefined, async () => {
    events.push("first");
    entered.resolve();
    await release.promise;
    throw failure;
  });
  const rejected = assert.rejects(first, error => error === failure);
  await entered.promise;
  const second = withNativeRecoveryLock("android", "registration:synthetic", undefined, async () => {
    events.push("second");
    return 2;
  });
  try {
    await Promise.resolve();
    assert.deepEqual(events, ["first"]);
  } finally {
    release.resolve();
  }
  await rejected;
  assert.equal(await second, 2);
  assert.deepEqual(events, ["first", "second"]);
  assert.equal(await withNativeRecoveryLock("android", "registration:synthetic", undefined, async () => 3), 3);
});

test("unrelated native recovery keys do not block one another", async () => {
  const entered = deferred();
  const release = deferred();
  const first = withNativeRecoveryLock("android", "catalog:synthetic-a", undefined, async () => {
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  try {
    assert.equal(await withNativeRecoveryLock("android", "catalog:synthetic-b", undefined, async () => "independent"), "independent");
  } finally {
    release.resolve();
    await first;
  }
});

test("native Merchant exclusion rejects unsupported and browser platforms", async () => {
  for (const platform of ["unknown", "web"]) {
    await assert.rejects(withNativeRecoveryLock(platform, "fixture", undefined, async () => assert.fail("unexpected action")), /MUTATION_RECOVERY_LOCK_UNAVAILABLE/);
  }
});

test("command journal requires durable readback and never removes a successor", async () => {
  const attempt = { runId: "fixture-run-001", fingerprint: "a".repeat(64) };
  let raw = null, suppress = true, dispatched = 0;
  const port = {
    read: async () => raw,
    write: async (_key, next) => { if (!suppress) raw = next; },
    lock: async (_key, action) => action(),
  };
  const run = action => withMerchantCommandJournal(port, "original-key", parseAttempt, action);
  await assert.rejects(run(async journal => {
    await journal.replace(attempt);
    dispatched++;
  }), /RECOVERY_UNCONFIRMED/);
  assert.equal(dispatched, 0);
  suppress = false;
  await run(async journal => { await journal.replace(attempt); await journal.confirm(); dispatched++; });
  assert.equal(dispatched, 1);
  suppress = true;
  await assert.rejects(run(async journal => journal.replace(null)), /RECOVERY_UNCONFIRMED/);
  assert.deepEqual(parseAttempt(raw), attempt);
  const successor = { ...attempt, runId: "fixture-run-002" };
  await assert.rejects(run(async journal => { raw = JSON.stringify(successor); await journal.replace(null); }), /RECOVERY_CHANGED/);
  assert.deepEqual(parseAttempt(raw), successor);
  suppress = false;
  await run(async journal => journal.replace(null));
  assert.equal(raw, null);
});

test("a retired command journal cannot confirm or mutate an unchanged retained generation", async () => {
  const original={runId:"fixture-run-001",fingerprint:"a".repeat(64)};
  const replacement={...original,runId:"fixture-run-002"};
  let raw=JSON.stringify(original),writes=0,old;
  const port={read:async()=>raw,write:async(_key,next)=>{writes++;raw=next;},lock:async(_key,action)=>action()};
  await withMerchantCommandJournal(port,"scope",parseAttempt,async j=>{old=j;});
  await assert.rejects(old.confirm(),/RECOVERY_CHANGED/);
  await assert.rejects(old.replace(replacement),/RECOVERY_CHANGED/);
  assert.equal(writes,0);
  assert.deepEqual(parseAttempt(raw),original);
});

test("an unknown command storage transition poisons the visit instead of permitting a second write", async () => {
  const attempt={runId:"fixture-run-001",fingerprint:"a".repeat(64)};
  let raw=null,writes=0;
  const port={read:async()=>raw,write:async(_key,next)=>{writes++;if(writes>1)raw=next;},lock:async(_key,action)=>action()};
  await assert.rejects(withMerchantCommandJournal(port,"scope",parseAttempt,async journal=>{
    await assert.rejects(journal.replace(attempt),/RECOVERY_UNCONFIRMED/);
    await assert.rejects(journal.replace(attempt),/RECOVERY_CHANGED/);
    return "claimed";
  }),/RECOVERY_UNCONFIRMED/);
  assert.equal(raw,null);
  assert.equal(writes,1);
});

test("command exclusion is retained until an unawaited storage effect actually finishes",async()=>{
  const attempt={runId:"fixture-run-001",fingerprint:"a".repeat(64)};
  let raw=null,tail=Promise.resolve(),work;
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  const port={read:async()=>raw,write:async(_key,next)=>{entered.resolve();await release.promise;raw=next;},
    lock:(_key,action)=>{const next=tail.then(action);tail=next.then(()=>undefined,()=>undefined);return next;}};
  const first=withMerchantCommandJournal(port,"scope",parseAttempt,async journal=>{
    work=journal.replace(attempt);void work.catch(()=>undefined);await entered.promise;
  });
  const result=first.then(()=> "returned",()=> "rejected");
  await entered.promise;
  const next=withMerchantCommandJournal(port,"scope",parseAttempt,async journal=>journal.attempt);
  try{
    assert.equal(await Promise.race([next,new Promise(resolve=>setImmediate(()=>resolve("locked")))]),"locked");
    assert.equal(await Promise.race([result,new Promise(resolve=>setImmediate(()=>resolve("held")))]),"held");
  }finally{release.resolve();}
  assert.equal(await result,"rejected");
  await work.catch(()=>undefined);
  assert.deepEqual(await next,attempt);
});


const parseAttempt = raw => raw === null ? null : Object.freeze(JSON.parse(raw));

test("a swallowed readback, cancellation or storage failure cannot become a successful claim", async () => {
  const attempt = { runId: "fixture-run-001", fingerprint: "a".repeat(64) };
  for (const mode of ["lost", "throw", "cancel", "generation"]) {
    let raw = null, writes = 0;
    const controller = new AbortController();
    const failure = Error("storage refused");
    const port = {
      read: async () => raw,
      write: async (_key, next) => {
        writes++;
        if (mode === "throw") throw failure;
        if (mode === "cancel") { raw = next; controller.abort(); }
      },
      lock: async (_key, action) => action(),
    };
    const operation = withMerchantCommandJournal(port, "scope", parseAttempt, async journal => {
      if (mode === "generation") raw = JSON.stringify({ ...attempt, runId: "successor" });
      try { await journal.replace(attempt, controller.signal); } catch {}
      return "claimed";
    });
    await assert.rejects(operation, mode === "throw" ? error => error === failure :
      mode === "cancel" ? { name: "AbortError" } : mode === "generation" ? /RECOVERY_CHANGED/ : /RECOVERY_UNCONFIRMED/);
    assert.equal(writes, mode === "generation" ? 0 : 1);
    assert.equal(raw, mode === "cancel" ? JSON.stringify(attempt) :
      mode === "generation" ? JSON.stringify({ ...attempt, runId: "successor" }) : null);
  }
});

test("a re-entrant storage callback cannot admit a second transition before the in-flight claim", async () => {
  const attempt = { runId: "fixture-run-001", fingerprint: "a".repeat(64) };
  let journal, raw = null, writes = 0, reentered = false, inner;
  const port = {
    read: async () => {
      if (journal && !reentered) {
        reentered = true;
        inner = journal.replace({ ...attempt, runId: "second" });
        void inner.catch(() => undefined);
      }
      return raw;
    },
    write: async (_key, next) => { writes++; raw = next; },
    lock: async (_key, action) => action(),
  };
  await assert.rejects(withMerchantCommandJournal(port, "scope", parseAttempt, async owner => {
    journal = owner;
    await assert.rejects(owner.replace(attempt), /RECOVERY_CHANGED/);
    return "claimed";
  }), /RECOVERY_CHANGED/);
  await assert.rejects(inner, /RECOVERY_CHANGED/);
  assert.equal(writes, 0);
  assert.equal(raw, null);
});

test("replacement captures the original nested command before deferred work or storage callbacks", async () => {
  const value = { runId: "original", fingerprint: "a".repeat(64), nested: { revision: 1 } };
  const original = structuredClone(value);
  let raw = null, writes = 0;
  const port = {
    read: async () => raw,
    write: async (_key, next) => { writes++; raw = next; },
    lock: async (_key, action) => action(),
  };
  await withMerchantCommandJournal(port, "scope", parseAttempt, async journal => {
    const work = journal.replace(value);
    value.runId = "replacement";
    value.nested.revision = 2;
    await work;
    assert.deepEqual(journal.attempt, original);
  });
  assert.deepEqual(JSON.parse(raw), original);
  assert.equal(writes, 1);
});

test("reentrant capture poisons the transition before any storage effect", async () => {
  let raw = null, writes = 0, nested, journal;
  const value = { runId: "original", fingerprint: "a".repeat(64) };
  const port = {
    read: async () => raw,
    write: async (_key, next) => { writes++; raw = next; },
    lock: async (_key, action) => action(),
  };
  await assert.rejects(withMerchantCommandJournal(port, "scope", parseAttempt, async admitted => {
    journal = admitted;
    await assert.rejects(journal.replace({ ...value, toJSON() {
      nested = journal.replace({ ...value, runId: "replacement" });
      return value;
    } }), /RECOVERY_CHANGED/);
    return "not claimed";
  }), /RECOVERY_CHANGED/);
  await assert.rejects(nested, /RECOVERY_CHANGED/);
  assert.equal(raw, null);
  assert.equal(writes, 0);
});

test("capture failure cannot be swallowed or followed by a new write", async () => {
  let raw = null, writes = 0;
  const failure = Error("invalid capture");
  const port = {
    read: async () => raw,
    write: async (_key, next) => { writes++; raw = next; },
    lock: async (_key, action) => action(),
  };
  await assert.rejects(withMerchantCommandJournal(port, "scope", parseAttempt, async journal => {
    await assert.rejects(journal.replace({ toJSON() { throw failure; } }), error => error === failure);
    await assert.rejects(journal.replace({ runId: "replacement" }), /RECOVERY_CHANGED/);
    return "not claimed";
  }), error => error === failure);
  assert.equal(raw, null);
  assert.equal(writes, 0);
});

test("a cancelled caller-bound journal retains its lock through final readback and refuses the result", async () => {
  let raw = null, reads = 0, nextEntered = false;
  const abort = new AbortController(), entered = Promise.withResolvers(), release = Promise.withResolvers();
  const original = { runId: "original", fingerprint: "a".repeat(64) };
  const port = {
    read: async () => {
      if (++reads === 4) { entered.resolve(); await release.promise; }
      return raw;
    },
    write: async (_key, next) => { raw = next; },
    lock: (key, action, signal) => withNativeRecoveryLock("android", key, signal, action),
  };
  const claim = withMerchantCommandJournal(port, "caller-visit", parseAttempt, async journal => {
    await journal.replace(original);
    return "claimed";
  }, { signal: abort.signal });
  const rejection = assert.rejects(claim, { name: "AbortError" });
  await entered.promise;
  abort.abort();
  const next = withMerchantCommandJournal(port, "caller-visit", parseAttempt, async journal => {
    nextEntered = true;
    return journal.attempt;
  });
  try {
    await Promise.resolve();
    assert.equal(nextEntered, false);
    assert.equal(raw, JSON.stringify(original));
  } finally { release.resolve(); }
  await rejection;
  assert.deepEqual(await next, original);
  assert.equal(nextEntered, true);
});

test("a queued Merchant observation cancels without entering or releasing a durable writer", async () => {
  const key = "merchant-queued-observation";
  const abort = new AbortController(), entered = Promise.withResolvers(), release = Promise.withResolvers();
  const original = { runId: "original", fingerprint: "a".repeat(64) };
  let raw = null, reads = 0, writes = 0, successorRan = false;
  const port = {
    read: async () => { reads++; return raw; },
    write: async (_key, next) => { writes++; raw = next; },
    lock: (key, action, signal) => withNativeRecoveryLock("android", key, signal, action),
  };
  const held = withMerchantCommandJournal(port, key, parseAttempt, async journal => {
    await journal.replace(original);
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  const observedReads = reads;
  const claim = withMerchantCommandJournal(port, key, parseAttempt, async () => {
    assert.fail("cancelled Merchant observation acquired the slot");
  }, { signal: abort.signal });
  const outcome = claim.then(() => "accepted", error => error);
  abort.abort();
  const successor = withMerchantCommandJournal(port, key, parseAttempt, async journal => {
    successorRan = true;
    return journal.attempt;
  });
  try {
    assert.equal(await Promise.race([outcome, new Promise(resolve => setImmediate(() => resolve("pending")))]), abort.signal.reason);
    assert.equal(reads, observedReads);
    assert.equal(writes, 1);
    assert.equal(successorRan, false);
    assert.equal(raw, JSON.stringify(original));
  } finally {
    release.resolve();
    await Promise.all([held, outcome, successor]);
  }
  assert.deepEqual(await successor, original);
  assert.equal(writes, 1);
});

test("caller-bound journal passes cancellation to acquisition and checks after lock release", async () => {
  for (const phase of ["queued", "released"]) {
    const abort = new AbortController();
    let reads = 0, writes = 0, invoked = false;
    const port = {
      read: async () => { reads++; return null; },
      write: async () => { writes++; },
      async lock(_key, action, signal) {
        assert.equal(signal, abort.signal);
        if (phase === "queued") abort.abort();
        const result = await action();
        abort.abort();
        return result;
      },
    };
    await assert.rejects(withMerchantCommandJournal(port, "caller-visit", parseAttempt, async journal => {
      invoked = true;
      return journal.attempt;
    }, { signal: abort.signal }), { name: "AbortError" });
    assert.equal(invoked, phase === "released");
    assert.equal(reads, phase === "released" ? 2 : 0);
    assert.equal(writes, 0);
  }
});

test("settlement visit remains independent of a retired initiating transition", async () => {
  const abort = new AbortController();
  let raw = null;
  const port = {
    read: async () => raw,
    write: async (_key, next) => { raw = next; },
    lock: (key, action, signal) => withNativeRecoveryLock("android", key, signal, action),
  };
  const original = { runId: "original", fingerprint: "a".repeat(64) };
  await withMerchantCommandJournal(port, "settlement-visit", parseAttempt, async journal => {
    await journal.replace(original, abort.signal);
    abort.abort();
    await journal.replace({ ...original, settled: true });
  });
  assert.deepEqual(JSON.parse(raw), { ...original, settled: true });
});
