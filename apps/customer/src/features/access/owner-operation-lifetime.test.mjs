import assert from "node:assert/strict";
import { test } from "node:test";
import { runCustomerOwnerOperation } from "./owner-operation-lifetime.ts";

const live = () => new AbortController().signal;
const fail = (cause, interrupted) => ({ cause, interrupted });

test("the shared operation refuses already cancelled callers without dispatch", async () => {
  const caller = AbortSignal.abort();
  const result = await runCustomerOwnerOperation(caller, 1000, async () => assert.fail("cancelled work admitted"), fail);
  assert.equal(result.interrupted, true);
  assert.equal(result.cause, caller.reason);
});

test("elapsed budget cancels the real signal and retires late callbacks", async t => {
  let mono = 100, check, observed;
  t.mock.method(performance, "now", () => mono);
  const result = await runCustomerOwnerOperation(live(), 1000, async (signal, current) => {
    observed = signal;
    check = current;
    mono += 1000;
    current();
    assert.fail("late work admitted");
  }, fail);
  assert.equal(result.interrupted, true);
  assert.equal(observed.aborted, true);
  assert.throws(check, { name: "AbortError" });
});

test("retirement after successful completion refuses deferred dispatch", async () => {
  let check;
  const result = await runCustomerOwnerOperation(live(), 1000, async (_signal, current) => {
    check = current;
    return "verified";
  }, fail);
  assert.equal(result, "verified");
  assert.throws(check, { name: "AbortError" });
});

test("timer retires a dependency that does not cooperate with cancellation", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let captured;
  const pending = Promise.withResolvers();
  const operation = runCustomerOwnerOperation(live(), 1000, async (signal, check) => {
    captured = { signal, check };
    return pending.promise;
  }, fail);
  t.mock.timers.tick(1000);
  const outcome = await operation;
  assert.equal(outcome.interrupted, true);
  assert.equal(captured.signal.aborted, true);
  pending.reject(new Error("late rejection"));
  await Promise.resolve();
  assert.throws(captured.check, { name: "AbortError" });
});

test("caller cancellation during final projection prevents publication", async () => {
  const caller = new AbortController();
  const result = await runCustomerOwnerOperation(caller.signal, 1000, async () => "value", fail, () => {
    caller.abort();
    return null;
  });
  assert.equal(result.interrupted, true);
});

test("owner failure is preserved while admitted, never confused with interruption", async () => {
  const error = new Error("owner refusal");
  const result = await runCustomerOwnerOperation(live(), 1000, async () => { throw error; }, fail);
  assert.deepEqual(result, { cause: error, interrupted: false });
});

test("a nonfinite or regressing monotonic clock cannot authorize an exchange", async t => {
  let mono = NaN;
  t.mock.method(performance, "now", () => mono);
  assert.equal((await runCustomerOwnerOperation(live(), 1000, async () => assert.fail("invalid clock admitted"), fail)).interrupted, true);
  mono = 100;
  const result = await runCustomerOwnerOperation(live(), 1000, async (_signal, check) => {
    mono = 99;
    check();
    assert.fail("regressing clock admitted");
  }, fail);
  assert.equal(result.interrupted, true);
});

test("one operation clock preserves observed elapsed time through owner settlement", async t => {
  const start = Date.now();
  let wall = start, mono = 100;
  t.mock.method(Date, "now", () => wall);
  t.mock.method(performance, "now", () => mono);
  const result = await runCustomerOwnerOperation(live(), 1000, async (_signal, check, now) => {
    assert.equal(now(), start);
    wall = start - 10000;
    mono += 500;
    check();
    return start + 200;
  }, fail, expiresAt => expiresAt);
  assert.equal(result.interrupted, true);
});

test("the original lifetime admits final evidence itself, not an arbitrary projection", async t => {
  const start = Date.now();
  let mono = 100;
  t.mock.method(Date, "now", () => start);
  t.mock.method(performance, "now", () => mono);
  for (const expiry of [NaN, Infinity, -Infinity, start, start - 1]) {
    const result = await runCustomerOwnerOperation(live(), 1000, async () => ({ expiresAt: expiry }), fail, value => value.expiresAt);
    assert.equal(result.interrupted, true);
  }
  const value = { expiresAt: start + 100 };
  assert.equal(await runCustomerOwnerOperation(live(), 1000, async () => value, fail, result => result.expiresAt), value);
  const late = await runCustomerOwnerOperation(live(), 1000, async (_signal, _check, _now, constrain) => {
    constrain(start + 100);
    mono += 100;
    return { expiresAt: start + 10000 };
  }, fail, result => result.expiresAt);
  assert.equal(late.interrupted, true);
});

test("the shared HTTP budget refuses negative clock anchors and invalid timer budgets before dispatch", async t => {
  let mono = -100;
  t.mock.method(performance, "now", () => mono);
  const result = await runCustomerOwnerOperation(live(), 1000, async () => assert.fail("negative clock admitted"), fail);
  assert.equal(result.interrupted, true);
  mono = 100;
  for (const budget of [0, -1, 0.5, NaN, Infinity, 2147483648]) {
    assert.equal((await runCustomerOwnerOperation(live(), budget,
      async () => assert.fail("invalid budget admitted"), fail)).interrupted, true);
  }
});

test("binding Identity evidence arms the earliest deadline and retains its clock through delivery",async t=>{
  const {createIdentityExpiryClock,parseVerifiedIdentitySession}=await import("@bthwani/identity");
  const start=Date.now();let wall=start,mono=100;
  t.mock.method(Date,"now",()=>wall);t.mock.method(performance,"now",()=>mono);
  const source=createIdentityExpiryClock();
  const session=parseVerifiedIdentitySession({actorId:"fixture",role:"customer",sessionExpiresAt:new Date(start+15000).toISOString()},source);
  wall=start+10000;source();wall=start;
  t.mock.timers.enable({apis:["setTimeout"]});
  let captured;
  const pending=Promise.withResolvers();
  const result=runCustomerOwnerOperation(live(),15000,async(signal,_check,_now,constrain)=>{
    captured=signal;
    constrain(start+15000,session);
    return pending.promise;
  },(cause,interrupted,expired)=>({cause,interrupted,expired}));
  mono+=5000;t.mock.timers.tick(5000);
  assert.equal((await result).expired,true);
  assert.equal(captured.aborted,true);
  pending.resolve("late");
});

test("Customer settlement is classified only after cleanup of the original lifetime", async t => {
  for (const invalidation of ["elapsed", "rollback", "nonfinite", "cancelled"]) {
    for (const refusal of [false, true]) {
      await t.test(`${invalidation}:${refusal ? "refusal" : "receipt"}`, async t => {
        let mono = 100, ownedSignal, check;
        const caller = new AbortController();
        const failure = new Error("owner refusal");
        t.mock.method(performance, "now", () => mono);
        const remove = AbortSignal.prototype.removeEventListener;
        t.mock.method(AbortSignal.prototype, "removeEventListener", function (...args) {
          remove.apply(this, args);
          if (this !== ownedSignal) return;
          if (invalidation === "cancelled") caller.abort();
          else mono = invalidation === "elapsed" ? 1100 : invalidation === "rollback" ? 99 : NaN;
        });
        const result = await runCustomerOwnerOperation(caller.signal, 1000, async (signal, current) => {
          ownedSignal = signal;
          check = current;
          if (refusal) throw failure;
          return "receipt";
        }, fail);
        assert.equal(result.interrupted, true);
        assert.equal(ownedSignal.aborted, true);
        assert.throws(check, { name: "AbortError" });
      });
    }
  }
});


test("elapsed time during the final Identity observation cannot admit a receipt or refusal", async t => {
  for (const refusal of [false, true]) {
    await t.test(refusal ? "refusal" : "receipt", async t => {
      const wall = Date.now();
      let mono = 100, advance = false, ownedSignal;
      const remove = AbortSignal.prototype.removeEventListener;
      t.mock.method(performance, "now", () => mono);
      t.mock.method(Date, "now", () => {
        if (advance) { advance = false; mono = 1100; }
        return wall;
      });
      t.mock.method(AbortSignal.prototype, "removeEventListener", function (...args) {
        remove.apply(this, args);
        if (this === ownedSignal) advance = true;
      });
      const result = await runCustomerOwnerOperation(live(), 1000, async signal => {
        ownedSignal = signal;
        if (refusal) throw new Error("owner refusal");
        return "receipt";
      }, fail);
      assert.equal(result.interrupted, true);
      assert.equal(ownedSignal.aborted, true);
    });
  }
});

test("elapsed time during the last predispatch Identity observation denies dispatch", async t => {
  const wall = Date.now();
  let mono = 100, observations = 0, dispatched = 0;
  t.mock.method(performance, "now", () => mono);
  t.mock.method(Date, "now", () => {
    if (++observations === 4) mono = 1100;
    return wall;
  });
  const result = await runCustomerOwnerOperation(live(), 1000, async () => {
    dispatched++;
    return "receipt";
  }, fail);
  assert.equal(dispatched, 0);
  assert.equal(result.interrupted, true);
});

test("elapsed time during the trailing budget sample cannot extend finite evidence", async t => {
  const wall = Date.now();
  let mono = 100, finishing = false, samples = 0, ownedSignal;
  const remove = AbortSignal.prototype.removeEventListener;
  t.mock.method(Date, "now", () => wall);
  t.mock.method(performance, "now", () => {
    if (finishing && ++samples === 3) mono = 200;
    return mono;
  });
  t.mock.method(AbortSignal.prototype, "removeEventListener", function (...args) {
    remove.apply(this, args);
    if (this === ownedSignal) finishing = true;
  });
  const result = await runCustomerOwnerOperation(live(), 1000, async (signal, _check, _now, constrain) => {
    ownedSignal = signal;
    constrain(wall + 100);
    return "receipt";
  }, (_cause, interrupted, expired) => ({ interrupted, expired }));
  assert.deepEqual(result, { interrupted: true, expired: false });
  assert.equal(ownedSignal.aborted, true);
});

test("invalid final expiry is not authoritative proof of a known expired session", async t => {
  const wall = Date.now();
  t.mock.method(Date, "now", () => wall);
  t.mock.method(performance, "now", () => 100);
  const classify = (_cause, interrupted, expired) => ({ interrupted, expired });
  for (const expiry of [NaN, Infinity, -Infinity, undefined]) {
    assert.deepEqual(await runCustomerOwnerOperation(live(), 1000, async () => expiry,
      classify, value => value), { interrupted: true, expired: false });
  }
  assert.deepEqual(await runCustomerOwnerOperation(live(), 1000, async () => wall,
    classify, value => value), { interrupted: true, expired: true });
});

test("a retired timer callback cannot abort the current bounded exchange", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const schedule = globalThis.setTimeout;
  const callbacks = [];
  t.mock.method(globalThis, "setTimeout", (fn, delay, ...args) => {
    callbacks.push(fn);
    return schedule(fn, delay, ...args);
  });
  const wall = Date.now();
  let ownedSignal;
  const result = await runCustomerOwnerOperation(live(), 1000, async (signal, check, _now, constrain) => {
    ownedSignal = signal;
    constrain(wall + 500);
    assert.equal(callbacks.length, 2);
    callbacks[0]();
    check();
    assert.equal(signal.aborted, false);
    return "receipt";
  }, fail);
  assert.equal(result, "receipt");
  callbacks[1]();
  assert.equal(ownedSignal.aborted, false);
});
