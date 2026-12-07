import assert from "node:assert/strict";
import { test } from "node:test";
import { bindIsolatedIdentityStorage, encodeIsolatedIdentityCookieCredential, isolatedIdentityBrowserOrigins, isolatedIdentityCredentialKey, isolatedIdentityStorageOrigin, parseIdentityActorExpectation, parseIsolatedIdentityCookieCredential } from "./index.ts";

test("isolated session storage never reads, overwrites or removes foreign or legacy state", async () => {
  const key = "bthwani.session.v1";
  const values = new Map([[key, "legacy"]]);
  const calls = [];
  const raw = {
    async get(k) { calls.push(k); return values.get(k) ?? null; },
    async put(k, value) { calls.push(k); values.set(k, value); },
    async remove(k) { calls.push(k); values.delete(k); },
  };
  const a = bindIsolatedIdentityStorage("http://127.0.0.1:3201", raw);
  const b = bindIsolatedIdentityStorage("http://127.0.0.1:3211", raw);
  for (const k of [key, key + ".refresh", key + ".pending", key + ".binding"]) {
    await a.put(k, "dev");
    assert.equal(await b.get(k), null);
    await b.put(k, "live");
    assert.equal(await a.get(k), "dev");
    assert.equal(await b.get(k), "live");
    await b.remove(k);
    assert.equal(await b.get(k), null);
    assert.equal(await a.get(k), "dev");
  }
  assert.equal(values.get(key), "legacy");
  assert.ok(calls.every(k => k !== key && /^[A-Za-z0-9_.-]+$/.test(k)));
});

test("only exact loopback origins with explicit port admit isolated credential storage", async () => {
  const accepted = ["http://127.0.0.1:3201", "http://127.0.0.1:3211", "http://localhost:3211",
    "http://10.0.2.2:3211", "https://127.0.0.1:3211"];
  const scopes = accepted.map(origin => {
    assert.equal(isolatedIdentityStorageOrigin(origin), origin);
    return isolatedIdentityCredentialKey(origin, "session");
  });
  assert.equal(new Set(scopes).size, accepted.length);
  const forbidden = () => assert.fail("storage dispatch");
  for (const origin of [undefined, null, "", "invalid", "http://localhost", "http://localhost:3211/",
    "https://foreign.invalid:3211", "ftp://localhost:3211", "http://user@localhost:3211",
    "http://localhost:03211", "http://localhost:3211?x=1", "http://localhost:0", "https://127.0.0.1:0"]) {
    assert.equal(isolatedIdentityStorageOrigin(origin), null);
    assert.throws(() => isolatedIdentityCredentialKey(origin, "session"), { code: "OWNER_UNAVAILABLE" });
    const store = bindIsolatedIdentityStorage(origin, { get: forbidden, put: forbidden, remove: forbidden });
    await assert.rejects(store.get("a"), { code: "OWNER_UNAVAILABLE" });
    await assert.rejects(store.put("a", "b"), { code: "OWNER_UNAVAILABLE" });
    await assert.rejects(store.remove("a"), { code: "OWNER_UNAVAILABLE" });
  }
});

test("credential key is canonical across web and installed storage", () => {
  const origin = "http://127.0.0.1:3211";
  assert.equal(isolatedIdentityCredentialKey(origin, "session"), "identity." + Buffer.from(origin).toString("hex") + ".session");
  for (const key of ["", "session/other", "a=b", "a; b", "session\n", "session\r", "session\u2028", undefined, null, 1, ["session"], new String("session")]) {
    assert.throws(() => isolatedIdentityCredentialKey(origin, key), { code: "OWNER_UNAVAILABLE" });
  }
});

test("isolated credential origin rejects non-text inputs without evaluating serializers", () => {
  let coercions = 0;
  const origin = "http://127.0.0.1:3211";
  const object = { toString() { coercions++; return origin; } };
  for (const raw of [object, [object], new URL(origin), 42]) {
    assert.equal(isolatedIdentityStorageOrigin(raw), null);
    assert.throws(() => isolatedIdentityCredentialKey(raw, "session"), { code: "OWNER_UNAVAILABLE" });
  }
  assert.equal(coercions, 0);
});

test("isolated browser session origins reject endpoint aliases and unusable listeners", () => {
  const browser = "http://localhost:8081";
  const identity = "http://127.0.0.1:3211";
  assert.deepEqual(isolatedIdentityBrowserOrigins(browser, identity), { browser, identity });
  assert.deepEqual(isolatedIdentityBrowserOrigins(identity, browser), { browser: identity, identity: browser });
  for (const value of [null, undefined, new URL(browser), "http://localhost:0",
    "http://127.0.0.1:0", "http://10.0.2.2:3211", "https://localhost:8081",
    "http://localhost:08081", "http://localhost:8081/", "http://localhost:80",
    "http://localhost:8081?x=1", "http://foreign.invalid:8081"]) {
    assert.equal(isolatedIdentityBrowserOrigins(value, identity), null);
    assert.equal(isolatedIdentityBrowserOrigins(browser, value), null);
  }
  assert.equal(isolatedIdentityBrowserOrigins(browser, "http://127.0.0.1:8081"), null);
  assert.equal(isolatedIdentityBrowserOrigins(browser, browser), null);
});

test("role-specific browser hosts accept the exact distinct Identity origin without admitting native storage", () => {
  const owner = "http://identity.bthwani.localhost:3211";
  for (const role of ["customer", "merchant", "captain"]) {
    const browser = "http://" + role + ".bthwani.localhost:8081";
    assert.deepEqual(isolatedIdentityBrowserOrigins(browser, owner), { browser, identity: owner });
    assert.equal(isolatedIdentityStorageOrigin(browser), null);
    assert.equal(isolatedIdentityBrowserOrigins(browser, "http://localhost:3211"), null);
    assert.equal(isolatedIdentityBrowserOrigins(browser, owner + "/"), null);
    assert.equal(isolatedIdentityBrowserOrigins(browser, "http://dsh.bthwani.localhost:3211"), null);
  }
  for (const browser of ["http://localhost:8081", "http://operator.bthwani.localhost:13000",
    "http://unknown.bthwani.localhost:8081", "http://customer.bthwani.localhost:3211",
    "http://customer.bthwani.localhost:08081", "https://customer.bthwani.localhost:8081",
    "http://customer.bthwani.localhost.evil.invalid:8081"]) {
    assert.equal(isolatedIdentityBrowserOrigins(browser, owner), null);
  }
  assert.equal(isolatedIdentityStorageOrigin(owner), null);
});
test("canonical cookie binding rejects aliases, mixed actors and non-text values", () => {
  const origin = "http://127.0.0.1:3211";
  const token = Buffer.alloc(32, 11).toString("base64url");
  for (const actorId of ["fixture-a", "\u0639\u0644\u064a😀%", "a|b", "\ufeff"]) {
    const encoded = token + "|" + encodeURIComponent(origin) + "|" + encodeURIComponent(actorId);
    assert.equal(encodeIsolatedIdentityCookieCredential(origin, token, actorId), encoded);
    assert.deepEqual(parseIsolatedIdentityCookieCredential(encoded, origin), {token, actorId});
    assert.equal(parseIdentityActorExpectation(encodeURIComponent(actorId)), actorId);
    assert.equal(parseIsolatedIdentityCookieCredential(encoded, "http://localhost:3211"), null);
  }
  for (const value of [null, {}, [], token, token+"|"+encodeURIComponent(origin)+"|%61",
    token+"|"+encodeURIComponent(origin)+"|%FF", token+"|"+encodeURIComponent(origin)+"|",
    token+"|"+encodeURIComponent(origin)+"|a|b", token+"|http://127.0.0.1:3211|a"]) {
    assert.equal(parseIsolatedIdentityCookieCredential(value, origin), null);
  }
  for (const actor of [null, "", "%FF", "%61", "a%00b", "%ED%A0%80"]) assert.equal(parseIdentityActorExpectation(actor), null);
  assert.throws(() => encodeIsolatedIdentityCookieCredential(origin, "invalid", "a"), {code:"OWNER_RESPONSE_INVALID"});
  assert.throws(() => encodeIsolatedIdentityCookieCredential(origin, token, ""), {code:"OWNER_RESPONSE_INVALID"});
  assert.throws(() => encodeIsolatedIdentityCookieCredential("https://127.0.0.1:3211", token, "a"), {code:"OWNER_RESPONSE_INVALID"});
});

test("all bound storage operations reject nonprimitive or non-ASCII keys before any storage effect", async () => {
  const origin = "http://127.0.0.1:3211";
  let reads = 0, effects = 0;
  const forged = { toString() { reads++; return reads === 1 ? "session" : "different"; } };
  const store = bindIsolatedIdentityStorage(origin, {
    async get() { effects++; return null; },
    async put() { effects++; },
    async remove() { effects++; },
  });
  assert.ok(Object.isFrozen(store));
  for (const key of [forged, ["session"], new String("session"), "session\n", "session\u2028", null]) {
    assert.throws(() => isolatedIdentityCredentialKey(origin, key), { code: "OWNER_UNAVAILABLE" });
    await assert.rejects(store.get(key), { code: "OWNER_UNAVAILABLE" });
    await assert.rejects(store.put(key, "fixture"), { code: "OWNER_UNAVAILABLE" });
    await assert.rejects(store.remove(key), { code: "OWNER_UNAVAILABLE" });
  }
  assert.equal(reads, 0);
  assert.equal(effects, 0);
  const token = Buffer.alloc(32, 11).toString("base64url");
  const encoded = encodeIsolatedIdentityCookieCredential(origin, token, "fixture-a");
  assert.ok(Object.isFrozen(parseIsolatedIdentityCookieCredential(encoded, origin)));
});
