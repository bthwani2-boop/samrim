import assert from "node:assert/strict";
import { test } from "node:test";
import { createCaptainAccessLifetime } from "./access-lifetime.ts";

test("Captain settles neither success nor refusal after its original deadline crosses during retirement", async t => {
  for (const result of ["success", "failure"]) {
    for (const sample of [1100, 500, 99, NaN]) {
      await t.test(`${result} / ${sample}`, async t => {
        let mono = 100;
        const originalClear = globalThis.clearTimeout;
        t.mock.method(performance, "now", () => mono);
        let retire = false;
        t.mock.method(globalThis, "clearTimeout", timer => {
          originalClear(timer);
          if (retire) { retire = false; mono = sample; }
        });
        const events = [];
        const lifetime = createCaptainAccessLifetime(() => {}, () => {}, () => {}, () => 100);
        const focus = lifetime.focus(true, () => true);
        t.after(() => focus.dispose());
        let signal;
        await lifetime.run(lifetime.capture(), {
          timeout: 1000,
          start() {},
          async task(s) {
            signal = s;
            mono = 1099;
            retire = true;
            if (result === "failure") throw new Error("refusal");
            return "receipt";
          },
          success: () => events.push("success"),
          failure: () => events.push("failure"),
          timeoutReached: () => events.push("timeout"),
        });
        assert.deepEqual(events, ["timeout"]);
        assert.equal(signal.aborted, true);
        assert.equal(lifetime.busy(), false);
      });
    }
  }
});

test("Captain delivery can synchronously reserve the next operation without reviving the retired one", async t => {
  const events = [];
  const lifetime = createCaptainAccessLifetime(() => {}, () => {}, () => {});
  const focus = lifetime.focus(true, () => true);
  t.after(() => focus.dispose());
  const visit = lifetime.capture();
  let next;
  await lifetime.run(visit, {
    timeout: 1000, start() {}, async task() { return 1; },
    success(value) {
      events.push(value);
      assert.equal(lifetime.busy(), false);
      next = lifetime.run(visit, {
        timeout: 1000, start() {}, async task() { return 2; },
        success: value => events.push(value), failure: assert.fail, timeoutReached: assert.fail,
      });
    },
    failure: assert.fail, timeoutReached: assert.fail,
  });
  await next;
  assert.deepEqual(events, [1, 2]);
  assert.equal(lifetime.busy(), false);
});

test("Captain lifetime refuses operation dispatch and outcomes on live platform denial", async t => {
  const { bindRouteFocus } = await import("@bthwani/device-readiness/route-foreground");
  for (const phase of ["start", "receipt"]) {
    await t.test(phase, async () => {
      const native = { currentState: "active", addEventListener() { return { remove() {} }; } };
      const lifetime = createCaptainAccessLifetime(() => {}, () => {}, () => {});
      const stop = bindRouteFocus("android", native, lifetime);
      try {
        let dispatches = 0, receipts = 0;
        const visit = lifetime.capture();
        await lifetime.run(visit, {
          timeout: 1000,
          start() { if (phase === "start") native.currentState = "background"; },
          async task() { dispatches++; native.currentState = "background"; return 1; },
          success() { receipts++; },
          failure: assert.fail, timeoutReached: assert.fail,
        });
        assert.equal(dispatches, phase === "start" ? 0 : 1);
        assert.equal(receipts, 0);
        assert.equal(lifetime.capture(), undefined);
        assert.equal(lifetime.busy(), false);
      } finally { stop(); }
    });
  }
});

test("Captain reserves the successor, never the retired request, during initial native clock acquisition", async t => {
  for (const replace of [false, true]) {
    await t.test(replace ? "replacement binding" : "same binding", async child => {
      const events = [];
      let armed = false, focus, successor;
      const lifetime = createCaptainAccessLifetime(() => {}, visit => {
        if (!focus) return;
        successor = lifetime.run(visit, {
          timeout: 1000,
          start() { events.push("new:start"); },
          async task() { return 2; },
          success() { events.push("new:success"); },
          failure: assert.fail, timeoutReached: assert.fail,
        });
      }, () => {}, () => 100);
      focus = lifetime.focus(true, () => true);
      try {
        const oldVisit = lifetime.capture();
        child.mock.method(performance, "now", () => {
          if (armed) {
            armed = false;
            focus.setActive(false);
            if (replace) {
              focus.dispose();
              focus = lifetime.focus(true, () => true);
            } else focus.setActive(true);
          }
          return 100;
        });
        armed = true;
        await lifetime.run(oldVisit, {
          timeout: 1000,
          start() { events.push("old:start"); },
          async task() { events.push("old:dispatch"); return 1; },
          success() { events.push("old:success"); },
          failure: assert.fail, timeoutReached: assert.fail,
        });
        await successor;
        assert.deepEqual(events, ["new:start", "new:success"]);
        assert.equal(lifetime.busy(), false);
      } finally { focus.dispose(); }
    });
  }
});

test("Captain expiry scheduling cannot overwrite a successor timer during the prior clock observation", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let clock = 100, armed = false, focus;
  const events = [];
  const lifetime = createCaptainAccessLifetime(() => {}, visit => {
    if (focus) lifetime.scheduleExpiry(visit, 300, () => events.push("new:expiry"));
  }, () => {}, () => {
    if (armed) {
      armed = false;
      focus.setActive(false);
      focus.setActive(true);
    }
    return clock;
  });
  focus = lifetime.focus(true, () => true);
  try {
    armed = true;
    lifetime.scheduleExpiry(lifetime.capture(), 200, () => events.push("old:expiry"));
    // Replacing the current timer must retire its actual successor slot.
    lifetime.clearExpiry();
    clock = 400;
    t.mock.timers.tick(500);
    assert.deepEqual(events, []);
  } finally { focus.dispose(); }
});
