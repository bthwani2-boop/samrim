import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { browserRecoveryStorage, withBrowserRecoveryLock, withLockedRecoveryGeneration, withNativeRecoveryLock } from "./index.ts";

test("a cancelled native waiter withdraws immediately without releasing the held writer or changing FIFO", async () => {
  for (const platform of ["android", "ios"]) {
    const key = "shared:" + platform;
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const aborted = new AbortController(), order = [];
    const first = withNativeRecoveryLock(platform, key, undefined, async () => {
      order.push("first");
      entered.resolve();
      await release.promise;
      order.push("settled");
    });
    await entered.promise;
    const reason = Error("retired caller");
    const second = withNativeRecoveryLock(platform, key, aborted.signal, async () => assert.fail("cancelled work ran"));
    const rejection = second.then(() => "accepted", error => error);
    const third = withNativeRecoveryLock(platform, key, undefined, async () => { order.push("third"); });
    const fourth = withNativeRecoveryLock(platform, key, undefined, async () => { order.push("fourth"); });
    aborted.abort(reason);
    try {
      const observed = await Promise.race([rejection, new Promise(resolve => setImmediate(() => resolve("pending")))]);
      assert.equal(observed, reason);
      await withNativeRecoveryLock(platform, key + ":other", undefined, async () => { order.push("other"); });
      assert.deepEqual(order, ["first", "other"]);
    } finally {
      release.resolve();
      await Promise.all([first, rejection, third, fourth]);
    }
    assert.deepEqual(order, ["first", "other", "settled", "third", "fourth"]);
  }
});

test("native cancellation cannot withdraw a granted durable writer before it settles", async () => {
  const key = "active-cancellation";
  const controller = new AbortController();
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let successorRan = false;
  const first = withNativeRecoveryLock("android", key, controller.signal, async () => {
    entered.resolve();
    await release.promise;
    return "persisted";
  });
  await entered.promise;
  const successor = withNativeRecoveryLock("android", key, undefined, async () => { successorRan = true; });
  controller.abort();
  try {
    assert.equal(await Promise.race([first, new Promise(resolve => setImmediate(() => resolve("held")))]), "held");
    assert.equal(successorRan, false);
  } finally {
    release.resolve();
    await successor;
  }
  assert.equal(await first, "persisted");
  assert.equal(successorRan, true);
});

test("native lock retires cancelled requests before dispatch and recovers after writer rejection", async () => {
  const key = "native-refusal";
  const reason = Error("cancel before acquisition");
  const preaborted = AbortSignal.abort(reason);
  await assert.rejects(withNativeRecoveryLock("android", key, preaborted, async () => assert.fail("preaborted request ran")),
    error => error === reason);
  const first = new AbortController();
  const cancelled = withNativeRecoveryLock("android", key, first.signal, async () => assert.fail("cancelled before dispatch ran"));
  first.abort(reason);
  await assert.rejects(cancelled, error => error === reason);
  const failure = Error("durable write rejected");
  const refused = withNativeRecoveryLock("android", key, undefined, async () => { throw failure; });
  const successor = withNativeRecoveryLock("android", key, undefined, async () => "recovered");
  await assert.rejects(refused, error => error === failure);
  assert.equal(await successor, "recovered");
  assert.equal(await withNativeRecoveryLock("android", key, undefined, async () => "reused"), "reused");
});

test("browser exclusion rejects missing native Web Locks and never dispatches", async t => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: {} });
  t.after(() => { if (descriptor) Object.defineProperty(globalThis, "navigator", descriptor); else delete globalThis.navigator; });
  await assert.rejects(withBrowserRecoveryLock("fixture", undefined, async () => assert.fail("dispatched without native lock")), /MUTATION_RECOVERY_LOCK_UNAVAILABLE/);
});

test("browser passes the caller signal and rejects cancellation at actual acquisition", async t => {
  const controller = new AbortController();
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: { request(key, options, action) {
    assert.equal(key, "fixture"); assert.equal(options.signal, controller.signal);
    controller.abort(); return action();
  } } } });
  t.after(() => { if (descriptor) Object.defineProperty(globalThis, "navigator", descriptor); else delete globalThis.navigator; });
  await assert.rejects(withBrowserRecoveryLock("fixture", controller.signal, async () => assert.fail("cancelled work ran")), { name: "AbortError" });
});

function generationFixture(raw = null) {
  const writes = [];
  const port = {
    read: async () => raw,
    write: async next => { writes.push(next); raw = next; },
    capture: value => value,
    encode: value => value,
    check: () => {},
    changed: () => Error("CHANGED"),
    unconfirmed: () => Error("UNCONFIRMED"),
  };
  return { port, writes, run: action => withLockedRecoveryGeneration(port, action) };
}

test("locked generation refuses nonprimitive observations and successors before any effect", async () => {
  for (const value of [undefined, 42, new String("pending"), { toString() { assert.fail("coercion"); } }]) {
    const f = generationFixture();
    f.port.read = async () => value;
    await assert.rejects(f.run(() => assert.fail("invalid observation admitted")), /CHANGED/);
    assert.deepEqual(f.writes, []);
    const g = generationFixture();
    await assert.rejects(g.run(async j => {
      await assert.rejects(j.replace(value), /CHANGED/);
      await assert.rejects(j.replace("successor"), /CHANGED/);
    }), /CHANGED/);
    assert.deepEqual(g.writes, []);
  }
  for (const captured of [null, undefined]) {
    const f = generationFixture("existing");
    f.port.capture = () => captured;
    await assert.rejects(f.run(() => assert.fail("invalid capture admitted")), /CHANGED/);
    assert.deepEqual(f.writes, []);
  }
});

test("lifetime and capture callbacks cannot reenter an admitted transition", async () => {
  for (const phase of ["check", "encode", "capture"]) {
    const f = generationFixture();
    let journal, inner, reentered = false;
    const reenter = () => {
      if (!journal || reentered) return;
      reentered = true;
      inner = journal.replace("competing");
      void inner.catch(() => undefined);
    };
    if (phase === "check") f.port.check = reenter;
    else f.port[phase] = value => { reenter(); return value; };
    await assert.rejects(f.run(async admitted => {
      journal = admitted;
      await assert.rejects(journal.replace("original"), /CHANGED/);
    }), /CHANGED/);
    await assert.rejects(inner, /CHANGED/);
    assert.deepEqual(f.writes, []);
  }
});

test("return-time lifetime checking cannot reopen a retired generation", async () => {
  const f = generationFixture();
  let journal, inner;
  f.port.check = () => {
    if (journal) {
      inner = journal.replace("late");
      void inner.catch(() => undefined);
    }
  };
  assert.equal(await f.run(async admitted => { journal = admitted; return "read"; }), "read");
  await assert.rejects(inner, /CHANGED/);
  assert.deepEqual(f.writes, []);
});

test("browser recovery uses exact original UTF-8 SHA-256, UUID and storage operations", async t => {
  const old = Object.getOwnPropertyDescriptor(globalThis, "window");
  const records = new Map();
  const unavailable = Error("storage denied");
  Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage: {
    getItem: key => records.get(key) ?? null,
    setItem: (key, value) => { if (key === "denied") throw unavailable; records.set(key, value); },
    removeItem: key => { if (key === "denied") throw unavailable; records.delete(key); },
  } } });
  t.after(() => old ? Object.defineProperty(globalThis, "window", old) : Reflect.deleteProperty(globalThis, "window"));
  for (const value of ["", "abc", "\u0627\u0644\u064a\u0645\u0646", "\u{1f600}", "\u0000", JSON.stringify(["a", "b", 1])]) {
    assert.equal(await browserRecoveryStorage.digest(value), createHash("sha256").update(value, "utf8").digest("hex"));
  }
  assert.match(browserRecoveryStorage.randomUUID(), /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  await browserRecoveryStorage.write("a", "original");
  await browserRecoveryStorage.write("b", "other");
  assert.equal(await browserRecoveryStorage.read("a"), "original");
  await browserRecoveryStorage.write("a", null);
  assert.equal(await browserRecoveryStorage.read("a"), null);
  await browserRecoveryStorage.remove("b");
  assert.equal(await browserRecoveryStorage.read("b"), null);
  await assert.rejects(browserRecoveryStorage.write("denied", "x"), error => error === unavailable);
  await assert.rejects(browserRecoveryStorage.remove("denied"), error => error === unavailable);
});

test("a successful recovery visit proves its final storage generation, including read-only and cleared visits", async () => {
  for (const mode of ["read", "confirmed", "replaced", "cleared"]) {
    const f = generationFixture("original");
    let current = "original";
    f.port.read = async () => current;
    f.port.write = async next => { f.writes.push(next); current = next; };
    await assert.rejects(f.run(async journal => {
      const observed = journal.attempt;
      if (mode === "confirmed") await journal.confirm();
      if (mode === "replaced") await journal.replace("next");
      if (mode === "cleared") await journal.replace(null);
      current = "successor";
      return observed;
    }), /CHANGED/);
    assert.equal(current, "successor");
    assert.deepEqual(f.writes, mode === "replaced" ? ["next"] : mode === "cleared" ? [null] : []);
  }
});

test("final recovery readback propagates failure and keeps the native slot until it settles", async () => {
  const failure = Error("final storage unavailable");
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const f = generationFixture("original");
  let reads = 0;
  f.port.read = async () => {
    if (++reads === 1) return "original";
    entered.resolve();
    await release.promise;
    throw failure;
  };
  const first = withNativeRecoveryLock("android", "final-readback-fixture", undefined, () =>
    f.run(async journal => journal.attempt));
  const outcome = first.then(() => ({ kind: "returned" }), error => ({ kind: "refused", error }));
  // Do not hang a regression run when the old implementation returns early.
  const observation = await Promise.race([entered.promise.then(() => "readback"), outcome.then(result => result.kind)]);
  assert.equal(observation, "readback");
  let successorRan = false;
  const successor = withNativeRecoveryLock("android", "final-readback-fixture", undefined, async () => { successorRan = true; });
  try { assert.equal(successorRan, false); }
  finally { release.resolve(); }
  assert.deepEqual(await outcome, { kind: "refused", error: failure });
  await successor;
  assert.equal(successorRan, true);
  assert.deepEqual(f.writes, []);
});
test("final readback rejects lifetime retirement and invalid storage without reopening a visit", async () => {
  for (const observed of [undefined, 7, new String("original"), null, "original"]) {
    const f = generationFixture("original");
    const controller = new AbortController();
    f.port.check = () => controller.signal.throwIfAborted();
    let reads = 0, journal, nested;
    f.port.read = async () => {
      if (++reads === 1) return "original";
      nested = journal.replace("competing");
      void nested.catch(() => undefined);
      if (observed === "original") controller.abort();
      return observed;
    };
    await assert.rejects(f.run(async admitted => {
      journal = admitted;
      return admitted.attempt;
    }), observed === "original" ? { name: "AbortError" } : /CHANGED/);
    await assert.rejects(nested, /CHANGED/);
    assert.deepEqual(f.writes, []);
  }
});

test("any caught admission refusal permanently fails the generation before a later successful check", async () => {
  for (const operation of ["attempt", "confirm", "replace"]) {
    const f = generationFixture("original");
    const failure = Error("admission refused");
    let refuse = false;
    f.port.check = () => { if (refuse) { refuse = false; throw failure; } };
    await assert.rejects(f.run(async generation => {
      refuse = true;
      if (operation === "attempt") assert.throws(() => generation.attempt, error => error === failure);
      else if (operation === "confirm") await assert.rejects(generation.confirm(), error => error === failure);
      else await assert.rejects(generation.replace("next"), error => error === failure);
      // The next check would succeed. Neither a caught denial nor a later
      // successful readback can restore the refused visit.
      return "not admissible";
    }), error => error === failure);
    assert.deepEqual(f.writes, []);
  }
});

test("synchronous generation observations and asynchronous transitions share one exclusive admission", async () => {
  for (const nested of ["attempt", "confirm", "replace"]) {
    const f = generationFixture("original");
    let journal, entered = false, inner;
    f.port.check = () => {
      if (!journal || entered) return;
      entered = true;
      if (nested === "attempt") {
        assert.throws(() => journal.attempt, /CHANGED/);
      } else {
        inner = nested === "confirm" ? journal.confirm() : journal.replace("competing");
        void inner.catch(() => undefined);
      }
    };
    await assert.rejects(f.run(async generation => {
      journal = generation;
      assert.throws(() => journal.attempt, /CHANGED/);
      return "not admissible";
    }), /CHANGED/);
    if (inner) await assert.rejects(inner, /CHANGED/);
    assert.deepEqual(f.writes, []);
  }
});

test("an observation cannot enter a pending storage transition even when the caller catches the refusal", async () => {
  const f = generationFixture("original");
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let reads = 0;
  f.port.read = async () => {
    if (++reads === 2) { entered.resolve(); await release.promise; }
    return "original";
  };
  await assert.rejects(f.run(async journal => {
    const pending = journal.replace("next");
    await entered.promise;
    try { assert.throws(() => journal.attempt, /CHANGED/); }
    finally { release.resolve(); }
    await assert.rejects(pending, /CHANGED/);
    return "not admissible";
  }), /CHANGED/);
  assert.deepEqual(f.writes, []);
});

test("sequential observations and confirmed durable transitions retain their original result contract", async () => {
  const f = generationFixture("original");
  const result = await f.run(async journal => {
    assert.equal(journal.attempt, "original");
    await journal.confirm();
    await journal.replace("next");
    assert.equal(journal.attempt, "next");
    await journal.replace(null);
    assert.equal(journal.attempt, null);
    await journal.confirm();
    return "settled";
  });
  assert.equal(result, "settled");
  assert.deepEqual(f.writes, ["next", null]);
});
