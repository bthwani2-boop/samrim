import assert from "node:assert/strict";
import { test } from "node:test";
import { dshDevelopmentBrowserOrigin } from "@bthwani/dsh";
import { identityDevelopmentBrowserOrigin } from "@bthwani/identity";
import { wltDevelopmentBrowserOrigin } from "@bthwani/wlt";
import { canonicalOperatorEntryRedirect, resolveIsolatedOperatorConfig } from "./operator-passkey-config.ts";

test("Operator entry is admitted only for the canonical isolated development topology", () => {
  const env = { NODE_ENV: "development", BTHWANI_ISOLATED_TEST_MODE: "true", OPERATOR_ENABLE_ISOLATED_PASSKEY: "true" };
  assert.deepEqual(resolveIsolatedOperatorConfig(env), { browserOrigin: "http://localhost:13000", bootstrap: false, recovery: false });
  assert.deepEqual([identityDevelopmentBrowserOrigin, dshDevelopmentBrowserOrigin, wltDevelopmentBrowserOrigin], ["http://identity.bthwani.localhost:3211", "http://dsh.bthwani.localhost:3212", "http://wlt.bthwani.localhost:3213"]);
  for (const patch of [{NODE_ENV:"production"},{NODE_ENV:"test"},{BTHWANI_ISOLATED_TEST_MODE:"false"},{OPERATOR_ENABLE_ISOLATED_PASSKEY:"false"}]) assert.equal(resolveIsolatedOperatorConfig({...env,...patch}),null);
  assert.deepEqual(resolveIsolatedOperatorConfig({...env,OPERATOR_ENABLE_ISOLATED_ROOT_BOOTSTRAP:"true",OPERATOR_ENABLE_ISOLATED_PASSKEY_RECOVERY:"true"}),{browserOrigin:"http://localhost:13000",bootstrap:true,recovery:true});
  assert.equal(canonicalOperatorEntryRedirect("127.0.0.1:13000"),"http://localhost:13000"+"/");
  for (const host of [null,"localhost:13000","127.0.0.1:13001","evil.localhost:13000","127.0.0.1:13000.evil"]) assert.equal(canonicalOperatorEntryRedirect(host),null);
});
