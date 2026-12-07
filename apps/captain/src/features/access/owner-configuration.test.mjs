import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { resolveDshBrowserOrigin } from "@bthwani/dsh";
import { resolveIdentityBrowserOrigin } from "@bthwani/identity";
import { resolveWltBrowserOrigin } from "@bthwani/wlt";
import { captainOwnerConfiguration } from "./owner-configuration.ts";

const names = ["IDENTITY", "DSH", "WLT"];
const keys = names.flatMap(name => ["EXPO_PUBLIC_BTHWANI_BROWSER_" + name + "_ORIGIN", "EXPO_PUBLIC_BTHWANI_ISOLATED_" + name + "_ORIGIN"]);
const native = ["http://127.0.0.1:3211", "http://127.0.0.1:3212", "http://127.0.0.1:3213"];
function withEnvironment(run) {
  const previous = keys.map(key => [key, process.env[key]]);
  try {
    for (const key of keys) delete process.env[key];
    run();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}
function nativeOrigins(values) {
  for (const [i, name] of names.entries()) {
    const key = "EXPO_PUBLIC_BTHWANI_ISOLATED_" + name + "_ORIGIN";
    if (values[i] === undefined) delete process.env[key];
    else process.env[key] = values[i];
  }
}
function origins(config) { return [config.identityOrigin, config.dshOrigin, config.wltOrigin]; }

test("Captain separates browser and admitted native owner destinations and anonymous intake", () => withEnvironment(() => {
  const screen = readFileSync(new URL("../join/captain-interest-screen.tsx", import.meta.url), "utf8");
  assert.match(screen, /Platform\.OS === "web"/);
  assert.ok(screen.includes("resolveDshBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN)"));
  assert.ok(screen.includes("process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_DSH_ORIGIN"));
  assert.doesNotMatch(screen, /captainOwnerConfiguration/);
  assert.match(screen, /createCaptainInterestForm\(publicDshOrigin\)/);
  assert.deepEqual([resolveIdentityBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN), resolveDshBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN), resolveWltBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_WLT_ORIGIN)], ["http://identity.bthwani.localhost:3211","http://dsh.bthwani.localhost:3212","http://wlt.bthwani.localhost:3213"]);
  assert.deepEqual(origins(captainOwnerConfiguration("android", true)), [undefined, "", undefined]);
  const web = ["http://identity.bthwani.localhost:4211","http://dsh.bthwani.localhost:4212","http://wlt.bthwani.localhost:4213"];
  for (const [i, name] of names.entries()) process.env["EXPO_PUBLIC_BTHWANI_BROWSER_" + name + "_ORIGIN"] = web[i];
  nativeOrigins(native);
  const android = captainOwnerConfiguration("android", true);
  assert.deepEqual([resolveIdentityBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN), resolveDshBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN), resolveWltBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_WLT_ORIGIN)], web);
  assert.deepEqual(origins(android), native);
  assert.ok(Object.isFrozen(android));
  assert.equal(Object.hasOwn(android, "publicDshOrigin"), false);
  process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN = "";
  assert.equal(resolveDshBrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN), "");
  assert.deepEqual(origins(captainOwnerConfiguration("android", true)), native);
  nativeOrigins([undefined, native[1], native[2]]);
  const guest = captainOwnerConfiguration("android", true);
  assert.deepEqual(origins(guest), [undefined, "", undefined]);
  assert.equal(process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_DSH_ORIGIN, native[1]);
}));

test("Captain native credential destinations reject wrong hosts, ports, release and emulator aliases without device evidence", () => withEnvironment(() => {
  nativeOrigins(native);
  for (const [platform, development] of [["android", false], ["ios", true], ["web", true], ["android", undefined]]) {
    assert.deepEqual(origins(captainOwnerConfiguration(platform, development)), [undefined, "", undefined]);
  }
  for (const dsh of ["https://foreign.example", "http://127.0.0.1:3213", "http://localhost:3212", native[1] + "/", undefined]) {
    nativeOrigins([native[0], dsh, native[2]]);
    assert.equal(captainOwnerConfiguration("android", true).dshOrigin, "");
  }
  for (const wlt of ["https://foreign.example", "http://127.0.0.1:3212", "http://localhost:3213", native[2] + "/", undefined]) {
    nativeOrigins([native[0], native[1], wlt]);
    assert.equal(captainOwnerConfiguration("android", true).wltOrigin, undefined);
  }
  nativeOrigins(["http://10.0.2.2:3211", "http://10.0.2.2:3212", "http://10.0.2.2:3213"]);
  const unknownDevice = captainOwnerConfiguration("android", true);
  assert.equal(unknownDevice.dshOrigin, "");
  assert.equal(unknownDevice.wltOrigin, undefined);
}));

test("Captain browser transport consumes original owners without native configuration aggregation", () => {
  for (const [file, owners] of [["./admission-transport.web.ts", ["Identity", "Dsh"]], ["./browser-standing-access.ts", ["Identity", "Dsh"]], ["../notifications/inbox-transport.web.ts", ["Identity", "Dsh"]], ["../wallet/wallet-transport.web.ts", ["Identity", "Wlt"]]]) {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.doesNotMatch(source, /captainOwnerConfiguration|owner-configuration/);
    for (const owner of owners) assert.ok(source.includes("resolve" + owner + "BrowserOrigin(process.env.EXPO_PUBLIC_BTHWANI_BROWSER_" + owner.toUpperCase() + "_ORIGIN)"));
  }
});
