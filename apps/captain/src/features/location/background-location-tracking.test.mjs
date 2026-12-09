import assert from "node:assert/strict";
import test from "node:test";
import {
  CAPTAIN_MISSION_LOCATION_TASK,
  parseCaptainLocationSample,
  registerCaptainMissionLocationTask,
  startCaptainMissionLocationTracking,
  stopCaptainMissionLocationTracking,
} from "./background-location-tracking.ts";

function makeLocationAdapter(overrides = {}) {
  let started = false;
  const calls = [];
  return {
    calls,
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

test("startCaptainMissionLocationTracking enforces platform, mission, consent, services, and stop-on-end", async () => {
  const { adapter, calls } = makeLocationAdapter();

  assert.deepEqual(
    await startCaptainMissionLocationTracking({ platform: "web", actorId: "cap-1", assignmentId: "assign-0001", location: adapter }),
    { status: "unsupported" },
  );
  assert.deepEqual(
    await startCaptainMissionLocationTracking({ platform: "android", actorId: "cap-1", assignmentId: "short", location: adapter }),
    { status: "invalid-mission" },
  );

  const noBg = makeLocationAdapter({ async getBackgroundPermissionsAsync() { return { granted: false }; } });
  assert.deepEqual(
    await startCaptainMissionLocationTracking({ platform: "android", actorId: "cap-1", assignmentId: "assign-0001", location: noBg.adapter }),
    { status: "permission-required", scope: "background" },
  );
  assert.equal(noBg.calls.length, 0);

  const started = await startCaptainMissionLocationTracking({ platform: "android", actorId: "cap-1", assignmentId: "assign-0001", location: adapter });
  assert.deepEqual(started, { status: "started", assignmentId: "assign-0001" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "start");
  assert.equal(calls[0][1], CAPTAIN_MISSION_LOCATION_TASK);

  const second = await startCaptainMissionLocationTracking({ platform: "android", actorId: "cap-1", assignmentId: "assign-0001", location: adapter });
  assert.deepEqual(second, { status: "already-running", assignmentId: "assign-0001" });
  assert.equal(calls.length, 1);

  assert.equal(await stopCaptainMissionLocationTracking({ platform: "android", location: adapter }), true);
  assert.equal(await stopCaptainMissionLocationTracking({ platform: "android", location: adapter }), false);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], ["stop", CAPTAIN_MISSION_LOCATION_TASK]);
});

test("registerCaptainMissionLocationTask validates WGS84 samples and ignores malformed data", async () => {
  assert.equal(parseCaptainLocationSample({ coords: { latitude: 91, longitude: 44 }, timestamp: 1000 }), null);
  assert.equal(parseCaptainLocationSample({ coords: { latitude: 15.3694, longitude: 44.191 }, timestamp: 0 }), null);

  let executor;
  const received = [];
  const tm = {
    isTaskDefined() { return Boolean(executor); },
    defineTask(_name, fn) { executor = fn; },
  };
  assert.equal(await registerCaptainMissionLocationTask((sample) => { received.push(sample); }, tm), true);
  assert.equal(await registerCaptainMissionLocationTask((sample) => { received.push(sample); }, tm), false);

  await executor({ data: { locations: [{ coords: { latitude: 15.3694, longitude: 44.191, accuracy: 12 }, timestamp: 1700000000000 }] } });
  await executor({ data: { locations: [{ coords: { latitude: Number.NaN, longitude: 44.191 }, timestamp: 1700000000000 }] } });
  assert.equal(received.length, 1);
  assert.deepEqual(received[0], { latitude: 15.3694, longitude: 44.191, accuracyMeters: 12, timestampMs: 1700000000000 });
});
