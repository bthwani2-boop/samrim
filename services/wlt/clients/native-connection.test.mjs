import assert from "node:assert/strict";
import test from "node:test";
import { isolatedNativeWltOrigin } from "./native-connection.ts";

test("native financial connection admits exact ADB or positively identified emulator only", () => {
  const identity = "http://10.0.2.2:1";
  const wallet = "http://10.0.2.2:65535";
  const connect = (platform, device, i, w, development = true) =>
    isolatedNativeWltOrigin(platform, device, i, w, development);
  assert.equal(connect("android", false, identity, wallet), wallet);
  for (const candidate of [undefined, null, [wallet], new String(wallet),
    "http://10.0.2.2:65536", "http://10.0.2.2:01", identity, "http://127.0.0.1:3213"]) {
    assert.equal(connect("android", false, identity, candidate), null);
  }
  // Identity's exact origin contract excludes serialized default-port aliases.
  // WLT itself retains its explicitly admitted default port.
  assert.equal(connect("android", false, "http://10.0.2.2:80", wallet), null);
  assert.equal(connect("android", false, identity, "http://10.0.2.2:80"), "http://10.0.2.2:80");
  assert.equal(connect("android", false, [identity], wallet), null);
  assert.equal(connect("ios", false, identity, wallet), null);
  assert.equal(connect("android", true, identity, wallet), null);
  assert.equal(connect("android", false, identity, wallet, false), null);
  const hostIdentity = "http://127.0.0.1:3211";
  const hostWallet = "http://127.0.0.1:3213";
  for (const device of [true, false, null, undefined]) {
    assert.equal(connect("android", device, hostIdentity, hostWallet), hostWallet);
    assert.equal(connect("android", device, hostIdentity, hostWallet, false), null);
  }
  for (const invalid of ["false", 0, {}, new Boolean(false)]) {
    assert.equal(connect("android", invalid, hostIdentity, hostWallet), null);
    assert.equal(connect("android", invalid, identity, wallet), null);
  }
  for (const wrong of ["http://localhost:3213", "http://127.0.0.1:3212", "http://127.0.0.1:3213/", "https://127.0.0.1:3213"]) {
    assert.equal(connect("android", true, hostIdentity, wrong), null);
  }
  assert.equal(connect("android", true, "http://127.0.0.1:3212", hostWallet), null);
  for (const invalid of ["http://127.1:3211", "http://127.0.0.1:03211", "http://127.0.0.1:3211/", "http://user@127.0.0.1:3211", "https://127.0.0.1:3211", "http://10.0.2.2:3211"]) {
    assert.equal(connect("android", true, invalid, hostWallet), null);
  }
  for (const invalid of ["http://10.0.2.2:1/", "http://10.0.2.2:01", "http://user@10.0.2.2:1", "https://10.0.2.2:1", "http://127.0.0.1:1"]) {
    assert.equal(connect("android", false, invalid, wallet), null);
  }
  assert.equal(connect("ios", true, hostIdentity, hostWallet), null);
  assert.equal(connect("web", true, hostIdentity, hostWallet), null);
});
