import assert from "node:assert/strict";
import test from "node:test";
import { createRetiredMissionLocationCleanup } from "./retired-mission-location.ts";

const task = "bthwani.captain.mission-location.v1";

test("an absent registration is confirmed without a stop or any other native effect", async () => {
  const calls = [];
  const reconcile = createRetiredMissionLocationCleanup({
    async isTaskRegisteredAsync(name) { calls.push(["read", name]); return false; },
    async stopLocationUpdatesAsync(name) { calls.push(["stop", name]); },
  });
  assert.equal(await reconcile(), true);
  assert.deepEqual(calls, [["read", task]]);
});

test("retires only the previously registered location task and reads back actual absence", async () => {
  let registered = true;
  const calls = [];
  const reconcile = createRetiredMissionLocationCleanup({
    async isTaskRegisteredAsync(name) { calls.push(["read", name]); return registered; },
    async stopLocationUpdatesAsync(name) { calls.push(["stop", name]); registered = false; },
  });
  assert.equal(await reconcile(), true);
  assert.deepEqual(calls, [["read", task], ["stop", task], ["read", task]]);
  assert.equal(await reconcile(), true);
  assert.deepEqual(calls.at(-1), ["read", task]);
});

test("a successful stop response is not proof when the native registration remains", async () => {
  let calls = 0;
  const reconcile = createRetiredMissionLocationCleanup({
    async isTaskRegisteredAsync() { return true; },
    async stopLocationUpdatesAsync() { calls++; },
  });
  assert.equal(await reconcile(), false);
  assert.equal(calls, 1);
});

test("a lost response or concurrent SDK retirement is resolved by native readback", async () => {
  let registered = true;
  const reconcile = createRetiredMissionLocationCleanup({
    async isTaskRegisteredAsync() { return registered; },
    async stopLocationUpdatesAsync() { registered = false; throw new Error("unknown response"); },
  });
  assert.equal(await reconcile(), true);
});

test("failed or invalid admission reads fail closed and later observations retry", async () => {
  let calls = 0;
  let stops = 0;
  const reconcile = createRetiredMissionLocationCleanup({
    async isTaskRegisteredAsync() {
      calls++;
      if (calls === 1) throw new Error("native read unavailable");
      return calls === 2 ? undefined : false;
    },
    async stopLocationUpdatesAsync() { stops++; },
  });
  assert.equal(await reconcile(), false);
  assert.equal(await reconcile(), false);
  assert.equal(await reconcile(), true);
  assert.equal(stops, 0);
});

test("a failed stop or failed readback never fabricates retirement and a later resume can reconcile", async () => {
  let registered = true;
  let reads = 0;
  let stops = 0;
  const reconcile = createRetiredMissionLocationCleanup({
    async isTaskRegisteredAsync() {
      if (++reads === 4) throw new Error("readback unavailable");
      return registered;
    },
    async stopLocationUpdatesAsync() {
      if (++stops === 1) throw new Error("stop failed");
      registered = false;
    },
  });
  assert.equal(await reconcile(), false);
  assert.equal(await reconcile(), false);
  assert.equal(await reconcile(), true);
  assert.equal(stops, 2);
});

test("overlapping native lifecycle observations share one attempt, without caching the result", async () => {
  let registered = true;
  let reads = 0;
  let stops = 0;
  let release;
  const barrier = new Promise(resolve => { release = resolve; });
  const reconcile = createRetiredMissionLocationCleanup({
    async isTaskRegisteredAsync() { reads++; return registered; },
    async stopLocationUpdatesAsync() { stops++; await barrier; registered = false; },
  });
  const first = reconcile();
  const second = reconcile();
  assert.equal(first, second);
  release();
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assert.equal(reads, 2);
  assert.equal(stops, 1);
  assert.equal(await reconcile(), true);
  assert.equal(reads, 3);
});
