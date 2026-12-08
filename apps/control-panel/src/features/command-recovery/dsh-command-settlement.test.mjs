import assert from "node:assert/strict";
import { test } from "node:test";
import { DshPublicError } from "@bthwani/dsh";
import { IdentityClientError, identitySessionClock } from "@bthwani/identity";
import { session } from "../../../tests/operator-browser-fixture.mjs";
import { dshCommandLifetime } from "./dsh-command-settlement.ts";

const refusal = (scope, error, signal) => dshCommandLifetime(scope, session(), signal).refusal(error);

test("store and policy refusals admit only exact owner outcomes", () => {
  const signal = new AbortController().signal;
  for (const [status, code, expected] of [
    [400, "INVALID_OPERATIONAL_CHANGE", "rejected"],
    [400, "INVALID_STORE_REGISTRATION", "rejected"],
    [401, "UNAUTHENTICATED", "denied"],
    [403, "STORE_OPERATION_FORBIDDEN", "denied"],
    [404, "STORE_NOT_FOUND", "conflict"],
    [409, "STORE_AVAILABILITY_VERSION_CONFLICT", "conflict"],
    [409, "OPERATIONAL_POLICY_VERSION_CONFLICT", "conflict"],
    [409, "STORE_REGISTRATION_POLICY_CHANGED", "conflict"],
    [409, "IDEMPOTENCY_KEY_REUSED", "unknown"],
    [409, "OTHER", "unknown"],
    [409, "UNKNOWN", "unknown"],
    [400, "OTHER", "unknown"],
    [400, "OWNER_RESPONSE_INVALID", "unknown"],
    [503, "OPERATION_RESULT_UNKNOWN", "unknown"],
  ]) {
    const error = new DshPublicError(status, code);
    assert.equal(refusal("store-policy", error).status, expected);
    assert.equal(refusal("store-policy", error, signal).status, expected);
  }
  assert.equal(refusal("store-policy", new IdentityClientError(409, "SESSION_CONTEXT_CHANGED"), signal).status, "unknown");
  assert.equal(refusal("store-policy", new IdentityClientError(401, "UNAUTHORIZED"), signal).status, "denied");
  assert.equal(refusal("store-policy", new IdentityClientError(401, "UNAUTHENTICATED")).status, "unknown");
  assert.equal(refusal("store-policy", new Error("network lost")).status, "unknown");
  assert.equal(refusal("store-policy", { status: 409 }, signal).status, "unknown");
  const cancelled = new AbortController();
  cancelled.abort();
  assert.equal(refusal("store-policy", new DshPublicError(409, "OPERATIONAL_POLICY_VERSION_CONFLICT"), cancelled.signal).status, "unknown");
});

test("operator command families never interpret a foreign owner or resource refusal as a terminal result", () => {
  const scopes = ["store-policy", "catalog-category", "catalog-vertical", "captain-standing", "stage-target"];
  const cases = [
    [409, "OPERATIONAL_POLICY_VERSION_CONFLICT", ["conflict","unknown","unknown","unknown","unknown"]],
    [409, "CATALOG_CATEGORY_CONFLICT", ["unknown","conflict","unknown","unknown","unknown"]],
    [409, "CATALOG_VERTICAL_CONFLICT", ["unknown","unknown","conflict","unknown","unknown"]],
    [409, "CAPTAIN_STANDING_VERSION_CONFLICT", ["unknown","unknown","unknown","conflict","unknown"]],
    [404, "STORE_NOT_FOUND", ["conflict","rejected","unknown","unknown","unknown"]],
    [400, "INVALID_REQUEST", ["unknown","rejected","rejected","rejected","rejected"]],
    [400, "INVALID_STORE_REGISTRATION", ["rejected","unknown","unknown","unknown","unknown"]],
    [409, "VERSION_CONFLICT", ["unknown","unknown","unknown","unknown","conflict"]],
    [409, "IDEMPOTENCY_KEY_REUSED", ["unknown","unknown","unknown","unknown","unknown"]],
  ];
  for (const [status, code, outcomes] of cases) {
    for (const [index, scope] of scopes.entries()) {
      assert.equal(refusal(scope, new DshPublicError(status, code)).status, outcomes[index]);
      assert.equal(refusal(scope, new IdentityClientError(status, code)).status, "unknown");
    }
  }
  const cancelled = AbortSignal.abort();
  for (const scope of scopes) {
    assert.deepEqual(refusal(scope, new IdentityClientError(401, "UNAUTHORIZED")), {status:"denied",httpStatus:401});
    assert.deepEqual(refusal(scope, new IdentityClientError(403, "FORBIDDEN")), {status:"denied",httpStatus:403});
    assert.deepEqual(refusal(scope, new IdentityClientError(403, "STORE_OPERATION_FORBIDDEN")), {status:"unknown"});
    assert.deepEqual(refusal(scope, new DshPublicError(403, "FORBIDDEN"), cancelled), {status:"unknown"});
  }
});

test("all command scopes preserve the original receipt clock and earliest settled refusal",async t=>{
  const start=Date.parse("2026-12-06T12:00:00Z");
  let mono=100;
  t.mock.timers.enable({apis:["Date"],now:start});
  t.mock.method(performance,"now",()=>mono);
  for(const [scope,code] of [["store-policy","OPERATIONAL_POLICY_VERSION_CONFLICT"],["catalog-category","CATALOG_CATEGORY_CONFLICT"],["catalog-vertical","CATALOG_VERTICAL_CONFLICT"],["captain-standing","CAPTAIN_STANDING_VERSION_CONFLICT"],["stage-target","VERSION_CONFLICT"]]){
    mono=100;t.mock.timers.setTime(start);
    const original=session("operator-a",new Date(start+60000).toISOString());
    const lifetime=dshCommandLifetime(scope,original);
    assert.deepEqual(lifetime.refusal(new DshPublicError(409,code,start+1000)),{status:"conflict"});
    mono=1101;t.mock.timers.setTime(start-10000);
    assert.deepEqual(lifetime.refusal(new DshPublicError(409,code,start+60000)),{status:"unknown"});
    assert.equal(lifetime.current(),false);
    assert.throws(()=>lifetime.admit(start+60000),/DSH_OPERATION_EXPIRED/);
  }
});

test("every command scope retires when the elapsed budget ends inside the Identity observation", async t => {
  const scopes = [
    ["store-policy", "OPERATIONAL_POLICY_VERSION_CONFLICT"],
    ["catalog-category", "CATALOG_CATEGORY_CONFLICT"],
    ["catalog-vertical", "CATALOG_VERTICAL_CONFLICT"],
    ["captain-standing", "CAPTAIN_STANDING_VERSION_CONFLICT"],
    ["stage-target", "VERSION_CONFLICT"],
  ];
  for (const [scope, code] of scopes) {
    for (const phase of ["current", "dispatch", "receipt", "refusal"]) {
      await t.test(scope + ":" + phase, child => {
        const start = Date.now();
        let mono = 100;
        let wall = start;
        let advance = false;
        child.mock.method(performance, "now", () => mono);
        const bound = session("operator-a", new Date(start + 60000).toISOString());
        identitySessionClock(bound, () => {
          if (advance) mono = 10101;
          return wall;
        });
        const lifetime = dshCommandLifetime(scope, bound);
        assert.equal(lifetime.current(), true);
        advance = true;
        if (phase === "current") assert.equal(lifetime.current(), false);
        else if (phase === "dispatch") assert.throws(() => lifetime.requireCurrent(), /DSH_OPERATION_EXPIRED/);
        else if (phase === "receipt") assert.throws(() => lifetime.admit(start + 30000), /DSH_OPERATION_EXPIRED/);
        else assert.deepEqual(lifetime.refusal(new DshPublicError(409, code, start + 30000)), { status: "unknown" });
        advance = false;
        wall = start + 1;
        assert.equal(lifetime.current(), false);
      });
    }
  }
});

test("Identity observation crossing the earliest receipt bound, cancellation or reentry cannot revive a command", async t => {
  for (const mode of ["expiry", "cancel", "reentry", "invalid-clock"]) {
    await t.test(mode, child => {
      const start = Date.now();
      let mono = 100;
      let effect = false;
      const parent = new AbortController();
      child.mock.method(performance, "now", () => mono);
      const bound = session("operator-a", new Date(start + 60000).toISOString());
      let lifetime;
      identitySessionClock(bound, () => {
        if (effect) {
          effect = false;
          if (mode === "expiry") mono += 1001;
          if (mode === "cancel") parent.abort();
          if (mode === "reentry") lifetime.current();
          if (mode === "invalid-clock") return NaN;
        }
        return start;
      });
      lifetime = dshCommandLifetime("stage-target", bound, parent.signal);
      lifetime.admit(start + 1000);
      effect = true;
      assert.equal(lifetime.current(), false);
      assert.equal(lifetime.current(), false);
      assert.deepEqual(lifetime.refusal(new DshPublicError(409, "VERSION_CONFLICT")), { status: "unknown" });
    });
  }
});
