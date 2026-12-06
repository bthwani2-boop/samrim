import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveWltBrowserOrigin } from "@bthwani/wlt";
import { customerBrowserOrigins } from "./browser-owner-configuration.ts";

test("Customer defaults and explicit empty/alternate browser origins retain the native environment contract", () => {
  const keys = ["EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN", "EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN", "EXPO_PUBLIC_BTHWANI_BROWSER_WLT_ORIGIN"];
  const original = keys.map(key => [key, process.env[key]]);
  try {
    for (const key of keys) delete process.env[key];
    assert.deepEqual([...Object.values(customerBrowserOrigins()), resolveWltBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_WLT_ORIGIN)], ["http://identity.bthwani.localhost:3211","http://dsh.bthwani.localhost:3212","http://wlt.bthwani.localhost:3213"]);
    process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN = "";
    process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN = "http://dsh.bthwani.localhost:4212";
    assert.equal(Object.hasOwn(customerBrowserOrigins(), "wlt"), false);
    process.env.EXPO_PUBLIC_BTHWANI_BROWSER_WLT_ORIGIN = "";
    assert.deepEqual([...Object.values(customerBrowserOrigins()), resolveWltBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_WLT_ORIGIN)], ["", "http://dsh.bthwani.localhost:4212", ""]);
  } finally {
    for (const [key, value] of original) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
});
