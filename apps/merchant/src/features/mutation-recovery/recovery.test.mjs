import assert from "node:assert/strict";
import { test } from "node:test";
import { withNativeMerchantCommand } from "./native-command-exclusion.ts";

const deferred = () => Promise.withResolvers();

test("same native recovery key excludes concurrent actions, including a queued action after rejection", async () => {
  const entered = deferred();
  const release = deferred();
  const failure = new Error("synthetic recovery rejection");
  const events = [];
  const first = withNativeMerchantCommand("android", "registration:synthetic", async () => {
    events.push("first");
    entered.resolve();
    await release.promise;
    throw failure;
  });
  const rejected = assert.rejects(first, error => error === failure);
  await entered.promise;
  const second = withNativeMerchantCommand("android", "registration:synthetic", async () => {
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
  assert.equal(await withNativeMerchantCommand("android", "registration:synthetic", async () => 3), 3);
});

test("unrelated native recovery keys do not block one another", async () => {
  const entered = deferred();
  const release = deferred();
  const first = withNativeMerchantCommand("android", "catalog:synthetic-a", async () => {
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  try {
    assert.equal(await withNativeMerchantCommand("android", "catalog:synthetic-b", async () => "independent"), "independent");
  } finally {
    release.resolve();
    await first;
  }
});

test("native Merchant exclusion rejects unsupported and browser platforms", async () => {
  for (const platform of ["unknown", "web"]) {
    await assert.rejects(withNativeMerchantCommand(platform, "fixture", async () => assert.fail("unexpected action")), /MUTATION_RECOVERY_LOCK_UNAVAILABLE/);
  }
});
