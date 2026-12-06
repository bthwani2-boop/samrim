import assert from "node:assert/strict";
import { test } from "node:test";
import { operatorBrowserOrigin, operatorOwnerOrigins } from "../features/session/operator-topology.ts";
import { canonicalOperatorEntryRedirect, resolveIsolatedOperatorConfig } from "./operator-passkey-config.ts";

test("Operator entry is admitted only for the canonical isolated development topology", () => {
  const env = { NODE_ENV: "development", BTHWANI_ISOLATED_TEST_MODE: "true", OPERATOR_ENABLE_ISOLATED_PASSKEY: "true" };
  assert.deepEqual(resolveIsolatedOperatorConfig(env), { browserOrigin: operatorBrowserOrigin, bootstrap: false, recovery: false });
  assert.ok(Object.isFrozen(operatorOwnerOrigins));
  assert.deepEqual(Object.values(operatorOwnerOrigins), ["http://identity.bthwani.localhost:3211", "http://dsh.bthwani.localhost:3212", "http://wlt.bthwani.localhost:3213"]);
  for (const patch of [{NODE_ENV:"production"},{NODE_ENV:"test"},{BTHWANI_ISOLATED_TEST_MODE:"false"},{OPERATOR_ENABLE_ISOLATED_PASSKEY:"false"}]) assert.equal(resolveIsolatedOperatorConfig({...env,...patch}),null);
  assert.deepEqual(resolveIsolatedOperatorConfig({...env,OPERATOR_ENABLE_ISOLATED_ROOT_BOOTSTRAP:"true",OPERATOR_ENABLE_ISOLATED_PASSKEY_RECOVERY:"true"}),{browserOrigin:operatorBrowserOrigin,bootstrap:true,recovery:true});
  assert.equal(canonicalOperatorEntryRedirect("127.0.0.1:13000"),operatorBrowserOrigin+"/");
  for (const host of [null,"localhost:13000","127.0.0.1:13001","evil.localhost:13000","127.0.0.1:13000.evil"]) assert.equal(canonicalOperatorEntryRedirect(host),null);
});
