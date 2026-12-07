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
        const focus = lifetime.focus(true);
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
  const focus = lifetime.focus(true);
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
