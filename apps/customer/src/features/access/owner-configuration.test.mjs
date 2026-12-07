import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveCustomerOwnerConfiguration } from "./owner-configuration-values.ts";

const native = Object.freeze({
  platform: "android",
  isDevice: true,
  development: true,
  identity: "http://127.0.0.1:3211",
  dsh: "http://127.0.0.1:3212",
  wlt: "http://127.0.0.1:3213",
});
const browser = "http://dsh.bthwani.localhost:3212";

test("Customer public discovery uses the DSH browser setting only on Web", () => {
  for (const [platform, browserDsh, publicDsh, expected] of [
    ["web", undefined, native.dsh, browser],
    ["web", "http://dsh.bthwani.localhost:4212", native.dsh, "http://dsh.bthwani.localhost:4212"],
    ["web", "", native.dsh, ""],
    ["android", browser, native.dsh, native.dsh],
    ["android", browser, "https://public.example", "https://public.example"],
    ["android", browser, undefined, ""],
  ]) {
    const config = resolveCustomerOwnerConfiguration({ ...native, platform, browserDsh, publicDsh });
    assert.equal(config.publicDshOrigin, expected);
    if (platform === "web") {
      assert.equal(config.nativeDshOrigin, null);
      assert.equal(config.nativeWltOrigin, null);
    }
  }
});

test("native credential destinations retain the original SDK topology admission", () => {
  for (const isDevice of [true, false, undefined, null]) {
    const config = resolveCustomerOwnerConfiguration({ ...native, isDevice, browserDsh: browser });
    assert.equal(config.nativeIdentityOrigin, native.identity);
    assert.equal(config.nativeDshOrigin, native.dsh);
    assert.equal(config.nativeWltOrigin, native.wlt);
    assert.equal(config.publicDshOrigin, "");
    assert.ok(Object.isFrozen(config));
  }
  for (const input of [
    { ...native, development: false },
    { ...native, platform: "ios" },
    { ...native, platform: "web" },
    { ...native, identity: undefined },
    { ...native, identity: "https://foreign.example" },
    { ...native, identity: "http://127.0.0.1:3214" },
    { ...native, dsh: native.wlt, wlt: native.dsh },
    { ...native, dsh: browser, wlt: "https://foreign.example" },
  ]) {
    const config = resolveCustomerOwnerConfiguration(input);
    assert.equal(config.nativeDshOrigin, null);
    assert.equal(config.nativeWltOrigin, null);
  }
  const emulator = { ...native, identity: "http://10.0.2.2:3211", dsh: "http://10.0.2.2:3212", wlt: "http://10.0.2.2:3213" };
  for (const isDevice of [true, undefined, null, false]) {
    const config = resolveCustomerOwnerConfiguration({ ...emulator, isDevice });
    assert.equal(config.nativeDshOrigin, isDevice === false ? emulator.dsh : null);
    assert.equal(config.nativeWltOrigin, isDevice === false ? emulator.wlt : null);
  }
});

test("public configuration retains explicit empty settings and independent link destination", () => {
  const defaultConfig = resolveCustomerOwnerConfiguration(native);
  assert.equal(defaultConfig.initialCity, "sanaa");
  assert.equal(defaultConfig.customerWebOrigin, undefined);
  const configured = resolveCustomerOwnerConfiguration({ ...native, initialCity: "aden", customerWebOrigin: "https://customer.example", publicDsh: "" });
  assert.equal(configured.initialCity, "aden");
  assert.equal(configured.customerWebOrigin, "https://customer.example");
  assert.equal(configured.publicDshOrigin, "");
  assert.equal(configured.nativeDshOrigin, native.dsh);
  assert.equal(resolveCustomerOwnerConfiguration({ ...native, initialCity: "" }).initialCity, "");
});
