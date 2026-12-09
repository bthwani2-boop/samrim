import assert from "node:assert/strict";
import test from "node:test";
import {
  CAPTAIN_MISSION_LOCATION_TASK,
  createCaptainMissionLocationController,
  parseCaptainLocationSample,
} from "./background-location-tracking.ts";

function makeLocationAdapter(overrides = {}) {
  let started = false;
  const calls = [];
  return {
    calls,
    isStarted: () => started,
    adapter: {
      async getForegroundPermissionsAsync() { return { granted: true }; },
      async getBackgroundPermissionsAsync() { return { granted: true }; },
      async hasServicesEnabledAsync() { return true; },
      async hasStartedLocationUpdatesAsync() { return started; },
      async startLocationUpdatesAsync(taskName, options) {
        calls.push(["start", taskName, options]);
        started = true;
      },
      async stopLocationUpdatesAsync(taskName) {
        calls.push(["stop", taskName]);
        started = false;
      },
      ...overrides,
    },
  };
}

function makeTaskManager() {
  let executor = null;
  return {
    getExecutor: () => executor,
    adapter: {
      isTaskDefined() { return Boolean(executor); },
      defineTask(_name, fn) { executor = fn; },
    },
  };
}

test("controller enforces platform, mission, permissions, services, and stop-on-end", async () => {
  const { adapter, calls } = makeLocationAdapter();
  const tm = makeTaskManager();
  const controller = createCaptainMissionLocationController({ location: adapter, taskManager: tm.adapter });

  assert.deepEqual(
    await controller.start({ platform: "web", actorId: "cap-1", assignmentId: "assign-0001" }),
    { status: "unsupported" },
  );
  assert.deepEqual(
    await controller.start({ platform: "android", actorId: "cap-1", assignmentId: "short" }),
    { status: "invalid-mission" },
  );

  const noBg = makeLocationAdapter({ async getBackgroundPermissionsAsync() { return { granted: false }; } });
  const noBgController = createCaptainMissionLocationController({ location: noBg.adapter, taskManager: makeTaskManager().adapter });
  assert.deepEqual(
    await noBgController.start({ platform: "android", actorId: "cap-1", assignmentId: "assign-0001" }),
    { status: "permission-required", scope: "background" },
  );
  assert.equal(noBg.calls.length, 0);

  const started = await controller.start({ platform: "android", actorId: "cap-1", assignmentId: "assign-0001" });
  assert.deepEqual(started, { status: "started", assignmentId: "assign-0001" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "start");
  assert.equal(calls[0][1], CAPTAIN_MISSION_LOCATION_TASK);

  const second = await controller.start({ platform: "android", actorId: "cap-1", assignmentId: "assign-0001" });
  assert.deepEqual(second, { status: "already-running", assignmentId: "assign-0001" });
  assert.equal(calls.length, 1);

  assert.equal(await controller.stop({ platform: "android" }), true);
  assert.equal(await controller.stop({ platform: "android" }), false);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], ["stop", CAPTAIN_MISSION_LOCATION_TASK]);
  assert.equal(controller.getSnapshot().mission, null);
  assert.equal(controller.getSnapshot().lastSample, null);
});

test("controller consumes validated WGS84 samples for active mission, switches cleanly, and drops samples when unbound", async () => {
  assert.equal(parseCaptainLocationSample({ coords: { latitude: 91, longitude: 44 }, timestamp: 1000 }), null);
  assert.equal(parseCaptainLocationSample({ coords: { latitude: 15.3694, longitude: 44.191 }, timestamp: 0 }), null);

  const loc = makeLocationAdapter();
  const tm = makeTaskManager();
  const controller = createCaptainMissionLocationController({ location: loc.adapter, taskManager: tm.adapter });
  const received = [];

  assert.equal(await controller.registerTask({ platform: "android" }), true);
  assert.equal(await controller.registerTask({ platform: "android" }), false);

  // No active mission: sample must be dropped and OS task defensively stopped if running.
  await tm.getExecutor()({ data: { locations: [{ coords: { latitude: 15.3694, longitude: 44.191, accuracy: 12 }, timestamp: 1700000000000 }] } });
  assert.equal(received.length, 0);
  assert.equal(controller.getSnapshot().lastSample, null);

  // Active mission consumes validated sample and ignores malformed sample.
  await controller.start({
    platform: "android",
    actorId: "cap-1",
    assignmentId: "assign-0001",
    onSample(mission, sample) { received.push({ mission, sample }); },
  });
  await tm.getExecutor()({ data: { locations: [{ coords: { latitude: 15.3694, longitude: 44.191, accuracy: 12 }, timestamp: 1700000000000 }] } });
  await tm.getExecutor()({ data: { locations: [{ coords: { latitude: Number.NaN, longitude: 44.191 }, timestamp: 1700000000001 }] } });
  assert.equal(received.length, 1);
  assert.deepEqual(received[0], {
    mission: { actorId: "cap-1", assignmentId: "assign-0001" },
    sample: { latitude: 15.3694, longitude: 44.191, accuracyMeters: 12, timestampMs: 1700000000000 },
  });
  assert.deepEqual(controller.getSnapshot().lastSample, received[0].sample);

  // Mission switch invalidates previous binding and clears prior sample.
  await controller.start({
    platform: "android",
    actorId: "cap-1",
    assignmentId: "assign-0002",
    onSample(mission, sample) { received.push({ mission, sample }); },
  });
  assert.equal(controller.getSnapshot().mission?.assignmentId, "assign-0002");
  assert.equal(controller.getSnapshot().lastSample, null);

  await tm.getExecutor()({ data: { locations: [{ coords: { latitude: 15.3700, longitude: 44.192, accuracy: 8 }, timestamp: 1700000005000 }] } });
  assert.equal(received.length, 2);
  assert.equal(received[1].mission.assignmentId, "assign-0002");
});

test("concurrent stop during in-flight start prevents late background tracking", async () => {
  let releasePermission;
  const permissionGate = new Promise((resolve) => { releasePermission = resolve; });
  const loc = makeLocationAdapter({
    async getBackgroundPermissionsAsync() {
      await permissionGate;
      return { granted: true };
    },
  });
  const tm = makeTaskManager();
  const controller = createCaptainMissionLocationController({ location: loc.adapter, taskManager: tm.adapter });

  const startPromise = controller.start({ platform: "android", actorId: "cap-1", assignmentId: "assign-0001" });
  const stopPromise = controller.stop({ platform: "android" });
  releasePermission();

  const [startOutcome] = await Promise.all([startPromise, stopPromise]);
  assert.deepEqual(startOutcome, { status: "superseded" });
  assert.equal(loc.isStarted(), false);
  assert.equal(controller.getSnapshot().mission, null);
});

test("OS task error stops collection and transient sink error recovers on next sample", async () => {
  const loc = makeLocationAdapter();
  const tm = makeTaskManager();
  const controller = createCaptainMissionLocationController({ location: loc.adapter, taskManager: tm.adapter });

  let shouldFail = true;
  await controller.start({
    platform: "android",
    actorId: "cap-1",
    assignmentId: "assign-0001",
    async onSample() {
      if (shouldFail) throw new Error("network down");
    },
  });

  await tm.getExecutor()({ data: { locations: [{ coords: { latitude: 15.36, longitude: 44.19 }, timestamp: 1700000010000 }] } });
  assert.equal(controller.getSnapshot().lastSinkError, "delivery-failed");
  assert.equal(controller.getSnapshot().lastSample?.timestampMs, 1700000010000);

  shouldFail = false;
  await tm.getExecutor()({ data: { locations: [{ coords: { latitude: 15.37, longitude: 44.20 }, timestamp: 1700000020000 }] } });
  assert.equal(controller.getSnapshot().lastSinkError, null);
  assert.equal(controller.getSnapshot().lastSample?.timestampMs, 1700000020000);

  // OS permission revocation / error stops updates and clears mission binding.
  await tm.getExecutor()({ error: { message: "permission revoked" } });
  assert.equal(loc.isStarted(), false);
  assert.equal(controller.getSnapshot().mission, null);
  assert.equal(controller.getSnapshot().outcome?.status, "services-disabled");
});
