import assert from "node:assert/strict";
import { test } from "node:test";
import {
  admitCurrentCustomerAsCaptain,
  admitCurrentCustomerAsMerchant,
  changeOriginalOperatorPermission,
  confirmIdentityRevocation,
  createBrowserIdentitySession,
  createIdentityExpiryClock,
  establishPersistentIdentitySession,
  IdentityClientError,
  isIdentityOwnerGrant,
  isIdentityPermissionDenied,
  isIdentityPhoneCode,
  isIdentitySessionContextChanged,
  isIdentitySessionContextLost,
  isIdentitySessionDenied,
  issueCustomerPhoneChallenge,
  normalizeOperatorPermissionReason,
  normalizeYemeniMobile,
  parseCustomerPhoneChallenge,
  readPersistentIdentityRole,
  readVerifiedIdentitySession,
  resumeCurrentCustomerCaptainSession,
  resumeCurrentCustomerMerchantSession,
  reviewOriginalOperatorPermissions,
  revokePersistentIdentitySession,
  revokeVerifiedIdentitySession,
  rotatePersistentIdentitySession,
  verifyCustomerPhoneChallenge,
} from "./index.ts";

test("only exact Identity denial can confirm a retired session; all other outcomes stay uncertain", async () => {
  const definitive = new IdentityClientError(401, "UNAUTHORIZED");
  assert.equal(isIdentitySessionDenied(definitive), true);
  let calls = 0;
  await confirmIdentityRevocation(async () => { calls++; });
  await confirmIdentityRevocation(async () => { calls++; throw definitive; });
  for (const failure of [
    new IdentityClientError(401, "OTHER"),
    new IdentityClientError(403, "FORBIDDEN"),
    new IdentityClientError(502, "OPERATION_RESULT_UNKNOWN"),
    new IdentityClientError(503, "OWNER_UNAVAILABLE"),
    { status: 401, code: "UNAUTHORIZED" },
    new Error("network"),
  ]) {
    assert.equal(isIdentitySessionDenied(failure), false);
    await assert.rejects(confirmIdentityRevocation(async () => { calls++; throw failure; }),
      error => error === failure);
  }
  assert.equal(calls, 8);
});

test("Yemeni mobile input becomes one canonical owner number", () => {
  for (const input of ["770000001", "+967770000001", "٧٧٠٠٠٠٠٠١", " ۷۷۰۰۰۰۰۰۱ "]) {
    assert.equal(normalizeYemeniMobile(input), "+967770000001");
  }
  assert.equal(normalizeYemeniMobile("720000001"), "+967720000001");
  for (const input of ["+12025550100", "790000001", "77000001", "abc770000001"]) {
    assert.equal(normalizeYemeniMobile(input), undefined);
  }
});

const origin = "https://identity.bthwani.test";
const bearer = Buffer.alloc(32, 17).toString("base64url");
const rotatedBearer = Buffer.alloc(32, 29).toString("base64url");
const familyId = "01234567-89ab-4def-8123-456789abcdef";
const familyContext = (actorId = "actor-123", role = "customer", id = familyId) => ({ actorId, role, familyId: id });
const expires = () => new Date(Date.now() + 15 * 60_000).toISOString();
const principal = () => ({ actorId: "actor-123", role: "customer", sessionExpiresAt: expires() });
const persistentPrincipal = () => ({ ...principal(), familyId });
const admission = () => ({ accessToken: rotatedBearer, sessionExpiresAt: expires() });
const response = (value, status = 200, headers = {}) =>
  new Response(JSON.stringify(value), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...(status === 401 ? { "WWW-Authenticate": 'Bearer realm="identity"' } : {}),
      ...headers,
    },
  });
const rejectsAs = (call, status, code) =>
  assert.rejects(call, error => error instanceof IdentityClientError &&
    error.status === status && error.code === code);

async function withFetch(fetcher, run) {
  const original = globalThis.fetch;
  globalThis.fetch = fetcher;
  try {
    return await run();
  } finally {
    globalThis.fetch = original;
  }
}

test("only opaque 256-bit base64url tokens are admitted; invalid origins never reach the network", async () => {
  assert.equal(bearer.length, 43);
  let calls = 0;
  await withFetch(async () => {
    calls++;
    return response(principal());
  }, async () => {
    for (const bad of [
      "", "not a URL", "http://identity.example.test",
      "https://operator:password@identity.example.test",
      "https://identity.example.test/path",
      "https://identity.example.test?token=leak",
      "https://identity.example.test/#fragment",
      "ftp://identity.example.test",
    ]) {
      await assert.rejects(() => readVerifiedIdentitySession(bad, bearer),
        error => error instanceof IdentityClientError &&
          error.code.startsWith("IDENTITY_ENDPOINT_"));
    }
    for (const bad of ["", "short", "A".repeat(43), "A".repeat(42) + "/", "A".repeat(44)]) {
      if (bad === "A".repeat(43)) continue; // Canonical base64url of zero bytes is valid.
      await rejectsAs(() => readVerifiedIdentitySession(origin, bad), 401, "UNAUTHORIZED");
    }
  });
  assert.equal(calls, 0);
});

test("Identity canonical endpoint admission rejects normalization before any credential or mutation dispatch", async () => {
  const { ownerRequest } = await import("./transport.ts");
  let calls = 0;
  await withFetch(async () => {
    calls++;
    return response(principal());
  }, async () => {
    for (const bad of [null, undefined, 42, new URL(origin)]) {
      await rejectsAs(() => readVerifiedIdentitySession(bad, bearer), 0, "IDENTITY_ENDPOINT_INVALID");
    }
    await rejectsAs(() => ownerRequest(origin, null, bearer, "GET", 200), 0, "IDENTITY_ENDPOINT_UNSAFE");
    const rejectedOrigins = [
      " https://identity.example.test ", "https://identity.example.test/a/..",
      "https://identity.example.test/%2e", "https://@identity.example.test",
      "https://identity.example.test:443", "https://IDENTITY.example.test",
      "https://identity.example.test?", "https://identity.example.test#",
      "http://127.1", "http://2130706433", "http://0x7f000001",
      "http://localhost:80", "http://localhost:0", "https://identity.example.test:0", "https://identity.example.test\\",
    ];
    for (const bad of rejectedOrigins) {
      await rejectsAs(() => readVerifiedIdentitySession(bad, bearer), 0, "IDENTITY_ENDPOINT_UNSAFE");
      await rejectsAs(() => revokeVerifiedIdentitySession(bad, bearer), 0, "IDENTITY_ENDPOINT_UNSAFE");
    }
    for (const path of [
      "/v1/./sessions/current", "/v1/unused/../sessions/current",
      "/v1/%2e/sessions/current", "/v1/sessions%2fcurrent",
      "/v1//sessions/current", "/v1/sessions/current/",
      "/v1/sessions/current?unused=1", "/v1/sessions/current#",
      "/v1/sessions/current\n", "/v1\\sessions/current",
      "//other.example.test/v1/sessions/current",
    ]) {
      await rejectsAs(() => ownerRequest(origin, path, bearer, "GET", 200), 0, "IDENTITY_ENDPOINT_UNSAFE");
    }
    assert.equal(calls, 0);
  });
  const acceptedOrigins = [
    "https://identity.example.test", "https://identity.example.test/",
    "https://identity.example.test:8443", "https://[::1]:8443",
    "http://localhost:8080", "http://127.0.0.1:8080/", "http://10.0.2.2:8080",
  ];
  for (const base of acceptedOrigins) {
    await withFetch(async (url, options) => {
      assert.equal(url, new URL(base).origin + "/v1/sessions/current");
      assert.equal(options.headers.Authorization, "Bearer " + bearer);
      calls++;
      return response(principal());
    }, () => readVerifiedIdentitySession(base, bearer));
  }
  assert.equal(calls, acceptedOrigins.length);
});


test("verified-session GET uses no cookies, redirects, cached data or Caller-supplied actor", async () => {
  const expected = principal();
  await withFetch(async (url, options) => {
    assert.equal(new URL(url).pathname, "/v1/sessions/current");
    assert.equal(options.method, "GET");
    assert.equal(options.redirect, "error");
    assert.equal(options.credentials, "omit");
    assert.equal(options.cache, "no-store");
    assert.equal(options.headers.Authorization, "Bearer " + bearer);
    assert.equal(options.headers.Accept, "application/json");
    assert.equal("body" in options, false);
    return response(expected);
  }, async () => assert.deepEqual(await readVerifiedIdentitySession(origin, bearer), expected));
});

test("Operator permission review binds the result to a single target and accepts only known scope revisions", async () => {
  const target = "operator-123";
  const permission = { permission: "operations", state: "REVOKED", version: 2 };
  const expected = { targetActorId: target, permissions: [permission] };
  await withFetch(async (url, options) => {
    assert.equal(new URL(url).pathname, "/v1/operators/operator-123/permissions");
    assert.equal(options.method, "GET");
    assert.equal(options.headers.Authorization, "Bearer " + bearer);
    assert.equal(options.cache, "no-store");
    return response(expected);
  }, async () => {
    const revisions = await reviewOriginalOperatorPermissions(origin, bearer, target);
    assert.deepEqual(revisions, [permission]);
    assert.ok(Object.isFrozen(revisions));
    assert.equal(Reflect.set(revisions, "0", { ...permission, state: "ACTIVE" }), false);
    await rejectsAs(() => reviewOriginalOperatorPermissions(origin, bearer, "invalid/id"), 400, "INVALID_REQUEST");
  });
  for (const value of [
    { ...expected, targetActorId: "operator-other" },
    { ...expected, permissions: [permission, permission] },
    { ...expected, permissions: [{ ...permission, permission: "partners" }] },
    { ...expected, permissions: [{ ...permission, version: 0 }] },
  ]) {
    await withFetch(async () => response(value), () =>
      rejectsAs(() => reviewOriginalOperatorPermissions(origin, bearer, target), 502, "OWNER_RESPONSE_INVALID"));
  }
});

test("Operator permission writes preserve the command and only acknowledge a matching owner receipt", async () => {
  const actorId = "synthetic-operator";
  const command = { state: "ACTIVE", expectedVersion: 0, operationId: "permission-op-1", reason: "سبب موثّق للاختبار" };
  const receipt = { targetActorId: actorId, permission: "operations", state: "ACTIVE", version: 1 };
  const send = () => changeOriginalOperatorPermission(origin, bearer, actorId, "operations", command);
  await withFetch(async (url, options) => {
    assert.equal(new URL(url).pathname, "/v1/operators/synthetic-operator/permissions/operations");
    assert.equal(options.method, "PATCH");
    assert.equal(options.headers.Authorization, "Bearer " + bearer);
    assert.equal(options.credentials, "omit");
    assert.equal(options.redirect, "error");
    assert.deepEqual(JSON.parse(options.body), command);
    return response(receipt);
  }, async () => assert.deepEqual(await send(), { permission: "operations", state: "ACTIVE", version: 1 }));
  for (const mismatch of [
    { targetActorId: "other-actor" }, { permission: "finance" }, { state: "REVOKED" }, { version: 2 },
  ]) {
    await withFetch(async () => response({ ...receipt, ...mismatch }),
      () => rejectsAs(send, 502, "OPERATION_RESULT_UNKNOWN"));
  }
  await withFetch(async () => response({ error: "CONFLICT" }, 409),
    () => rejectsAs(send, 409, "CONFLICT"));
  await withFetch(async () => { throw new Error("interrupted after dispatch"); },
    () => rejectsAs(send, 0, "OPERATION_RESULT_UNKNOWN"));
});

test("Operator permission read rejects malformed envelopes, rows and noncanonical target identifiers", async () => {
  const target = "operator-123";
  const row = { permission: "finance", state: "ACTIVE", version: 1 };
  const envelope = { targetActorId: target, permissions: [row] };
  for (const value of [null, [], false, {}, { ...envelope, extra: true },
    { ...envelope, permissions: null }, { ...envelope, permissions: Array(8).fill(row) },
    { ...envelope, permissions: [null] }, { ...envelope, permissions: [[]] },
    { ...envelope, permissions: [{ ...row, extra: true }] },
    { ...envelope, permissions: [{ ...row, state: "UNKNOWN" }] },
    { ...envelope, permissions: [{ ...row, version: "1" }] },
    { ...envelope, permissions: [{ ...row, version: 1.5 }] },
    { ...envelope, permissions: [{ ...row, version: Number.MAX_SAFE_INTEGER + 1 }] },
  ]) {
    await withFetch(async () => response(value),
      () => rejectsAs(() => reviewOriginalOperatorPermissions(origin, bearer, target), 502, "OWNER_RESPONSE_INVALID"));
  }
  await withFetch(async () => response({ targetActorId: target, permissions: [] }),
    async () => assert.deepEqual(await reviewOriginalOperatorPermissions(origin, bearer, target), []));
  for (const id of [null, "", "-first", "operator/id", "x".repeat(129)]) {
    await withFetch(async () => assert.fail("invalid target dispatched"),
      () => rejectsAs(() => reviewOriginalOperatorPermissions(origin, bearer, id), 400, "INVALID_REQUEST"));
  }
});

test("Operator permission write rejects invalid command fields before dispatch and rejects unverified receipts", async () => {
  const target = "operator-123";
  const command = { state: "ACTIVE", expectedVersion: 0, operationId: "permission-op-2", reason: "Synthetic permission test" };
  for (const [actor, scope, input] of [
    ["operator/id", "finance", command], [target, "unknown", command],
    [target, "finance", { ...command, state: "UNKNOWN" }],
    [target, "finance", { ...command, expectedVersion: -1 }],
    [target, "finance", { ...command, expectedVersion: 0.5 }],
    [target, "finance", { ...command, expectedVersion: Number.MAX_SAFE_INTEGER }],
    [target, "finance", { ...command, expectedVersion: "0" }],
    [target, "finance", { ...command, operationId: "short" }],
    [target, "finance", { ...command, reason: null }],
    [target, "finance", null], [target, "finance", []],
    [target, "finance", { ...command, operationId: 12345678 }],
    [target, "finance", { ...command, extra: true }],
  ]) {
    await withFetch(async () => assert.fail("invalid command dispatched"),
      () => rejectsAs(() => changeOriginalOperatorPermission(origin, bearer, actor, scope, input), 400, "INVALID_REQUEST"));
  }
  const receipt = { targetActorId: target, permission: "finance", state: "ACTIVE", version: 1 };
  for (const value of [null, [], false, {}, { ...receipt, extra: true }]) {
    await withFetch(async () => response(value),
      () => rejectsAs(() => changeOriginalOperatorPermission(origin, bearer, target, "finance", command), 502, "OPERATION_RESULT_UNKNOWN"));
  }
});

test("Operator permission reason schema and SDK admit the same Unicode scalar domain", async () => {
  const { readFile } = await import("node:fs/promises");
  const { parse } = await import("yaml");
  const contract = parse(await readFile(new URL("../contracts/openapi/paths/internal-actor-administration.yaml", import.meta.url), "utf8"));
  const reason = contract.paths["/v1/operators/{actorId}/permissions/{permission}"].patch.requestBody.content["application/json"].schema.properties.reason;
  assert.equal(reason.type, "string");
  assert.equal(reason.minLength, 10);
  assert.equal(reason.maxLength, 500);
  assert.equal(typeof reason.not?.pattern, "string", "contract must reject noncanonical whitespace and controls");
  const denied = new RegExp(reason.not.pattern, "u");
  const valid = "synthetic audit reason";
  const whitespace = ["\t", "\v", "\f", " ", "\u0085", "\u00A0", "\u1680", ...Array.from({length: 11}, (_, i) => String.fromCodePoint(0x2000 + i)), "\u2028", "\u2029", "\u202F", "\u205F", "\u3000"];
  for (const [value, expected] of [
    [valid, true], ["a".repeat(9), false], ["a".repeat(10), true], ["a".repeat(500), true], ["a".repeat(501), false],
    ["🟢".repeat(10), true], ["🟢".repeat(500), true], ["🟢".repeat(501), false],
    ["\uFEFF" + valid + "\uFEFF", true], ["\u200B" + valid + "\u200B", true], ["\uFFFD" + valid, true],
    ["synthetic\u0000audit", false], ["synthetic\raudit", false], ["synthetic\naudit", false],
    ...whitespace.flatMap(space => [[space + valid, false], [valid + space, false], ["synthetic" + space + "audit", true]]),
  ]) {
    const length = Array.from(value).length;
    assert.equal(length >= reason.minLength && length <= reason.maxLength && !denied.test(value), expected, JSON.stringify(value));
    assert.equal(normalizeOperatorPermissionReason(value) === value, expected, JSON.stringify(value));
  }
});

test("permission reason input normalizes only the Identity owner's Unicode whitespace and preserves valid scalars", () => {
  const reason = "سبب موثّق للاختبار";
  for (const space of [" ", "\t", "\u0085", "\u00A0", "\u1680", "\u2000", "\u200A", "\u2028", "\u2029", "\u202F", "\u205F", "\u3000"]) {
    assert.equal(normalizeOperatorPermissionReason(space + reason + space), reason, JSON.stringify(space));
  }
  for (const retained of ["\uFEFF", "\u200B", "\uFFFD"]) {
    assert.equal(normalizeOperatorPermissionReason(retained + reason + retained), retained + reason + retained);
  }
  for (const invalid of [null, undefined, 123, "", " ".repeat(10), "a".repeat(9), "a".repeat(501), "\n" + reason, reason + "\r", "\u0000" + reason, "\uD800" + reason, reason + "\uDC00"]) {
    assert.equal(normalizeOperatorPermissionReason(invalid), undefined, JSON.stringify(invalid));
  }
  assert.equal(normalizeOperatorPermissionReason("🟢".repeat(500)), "🟢".repeat(500));
  assert.equal(normalizeOperatorPermissionReason("🟢".repeat(501)), undefined);
});

test("permission reason normalization rejects oversized interior whitespace without quadratic work", () => {
  const input = "synthetic" + " ".repeat(100_000) + "audit";
  const start = performance.now();
  assert.equal(normalizeOperatorPermissionReason(input), undefined);
  assert.ok(performance.now() - start < 2500, "normalization must not rescan interior whitespace");
  assert.equal(normalizeOperatorPermissionReason("\u0085".repeat(100_000) + "synthetic audit" + "\u3000".repeat(100_000)), "synthetic audit");
  assert.equal(normalizeOperatorPermissionReason(" ".repeat(100_000)), undefined);
});

test("Operator permission commands reject invalid Unicode reasons before dispatch and preserve canonical scalar text", async () => {
  const target = "operator-123";
  const command = { state: "ACTIVE", expectedVersion: 0, operationId: "permission-reason", reason: "synthetic audit" };
  const send = reason => changeOriginalOperatorPermission(origin, bearer, target, "finance", { ...command, reason });
  for (const reason of [
    "", "a".repeat(9), "a".repeat(501), " synthetic audit", "synthetic audit ",
    "\u0085synthetic audit", "synthetic audit\u0085", "synthetic\u0000audit",
    "synthetic\raudit", "synthetic\naudit", "synthetic\uD800audit", "synthetic\uDC00audit",
    "🟢".repeat(9), "🟢".repeat(501),
  ]) {
    await withFetch(async () => assert.fail("invalid reason dispatched"), () =>
      rejectsAs(() => send(reason), 400, "INVALID_REQUEST"));
  }
  for (const reason of [
    "a".repeat(10), "a".repeat(500), "🟢".repeat(10), "🟢".repeat(500),
    "\uFEFFsynthetic audit", "synthetic audit\uFEFF", "سبب موثّق للاختبار",
    "synthetic\u0085audit", "synthetic \uFFFD audit",
  ]) {
    await withFetch(async (_url, options) => {
      assert.equal(JSON.parse(options.body).reason, reason);
      return response({ targetActorId: target, permission: "finance", state: "ACTIVE", version: 1 });
    }, async () => assert.deepEqual(await send(reason), { permission: "finance", state: "ACTIVE", version: 1 }));
  }
});

test("session scope is parsed from exactly the three owner fields and never implies Store rights", async () => {
  const valid = principal();
  await withFetch(async () => response(valid), async () => {
    const session = await readVerifiedIdentitySession(origin, bearer);
    assert.deepEqual(Object.keys(session).sort(), ["actorId", "role", "sessionExpiresAt"]);
    assert.equal("storeId" in session, false);
  });
  for (const value of [
    null, [], {},
    { ...valid, actorId: "" },
    { ...valid, actorId: " actor-123 " },
    { ...valid, role: "admin" },
    { ...valid, role: null },
    { ...valid, role: ["customer"] },
    { ...valid, storeId: "other-owner-store" },
    { ...valid, sessionExpiresAt: "not-a-date" },
    { ...valid, sessionExpiresAt: "2035-01-01" },
    { ...valid, sessionExpiresAt: new Date(Date.now() - 1000).toISOString() },
  ]) {
    await withFetch(async () => response(value),
      () => rejectsAs(() => readVerifiedIdentitySession(origin, bearer), 502, "OWNER_RESPONSE_INVALID"));
  }
});

test("actor admission does not depend on a platform TextEncoder", async () => {
  const { isIdentityActorId, parseVerifiedIdentitySession } = await import("./index.ts");
  const original = globalThis.TextEncoder;
  try {
    globalThis.TextEncoder = undefined;
    for (const actorId of ["a", "a".repeat(128), "\u0639".repeat(64), "\u{1F600}".repeat(32), "\ufeff", "e\u0301", "\u00e9", "a%b"]) {
      assert.equal(isIdentityActorId(actorId), true);
      assert.equal(parseVerifiedIdentitySession({ ...principal(), actorId }).actorId, actorId);
    }
    for (const actorId of [null, "", "a".repeat(129), "\u0639".repeat(65), "\u{1F600}".repeat(33), "\ud800", "\udc00", "a\u0085b", "a\u0000b", "\u00a0a", "a\u3000"]) {
      assert.equal(isIdentityActorId(actorId), false);
      assert.throws(() => parseVerifiedIdentitySession({ ...principal(), actorId }), { code: "OWNER_RESPONSE_INVALID" });
    }
  } finally {
    globalThis.TextEncoder = original;
  }
});

test("verified Identity actor IDs follow Go's UTF-8 byte and Unicode control limits", async () => {
  for (const actorId of ["ع".repeat(64), "\uFEFFactor"]) {
    const allowed = { ...principal(), actorId };
    await withFetch(async () => response(allowed),
      async () => assert.deepEqual(await readVerifiedIdentitySession(origin, bearer), allowed));
  }
  for (const actorId of ["ع".repeat(65), "actor\u0001name", "actor\u0085name", "actor\ud800name", "\u00a0actor", "actor\u2000"]) {
    await withFetch(async () => response({ ...principal(), actorId }),
      () => rejectsAs(() => readVerifiedIdentitySession(origin, bearer), 502, "OWNER_RESPONSE_INVALID"));
  }
});
test("phone proof carries exact JSON without credentials and logout requires a no-store 204", async () => {
  const phone = "+967770000033";
  const ticket = "a".repeat(48);
  const code = "123456";
  await withFetch(async (url, options) => {
    assert.equal(new URL(url).pathname, "/v1/customer-auth/phone-challenges");
    assert.equal(options.method, "POST");
    assert.equal(options.headers.Authorization, undefined);
    assert.equal(options.headers["Content-Type"], "application/json");
    assert.deepEqual(JSON.parse(options.body), { phone });
    return response({ ticket }, 201);
  }, async () => assert.equal(await issueCustomerPhoneChallenge(origin, phone), ticket));
  await withFetch(async (url, options) => {
    assert.equal(new URL(url).pathname, "/v1/customer-auth/phone-verification");
    assert.equal(options.method, "POST");
    assert.equal(options.headers.Authorization, undefined);
    assert.deepEqual(JSON.parse(options.body), { ticket, code });
    return response(admission());
  }, async () => assert.equal((await verifyCustomerPhoneChallenge(origin, ticket, code)).accessToken, rotatedBearer));
  await withFetch(async (url, options) => {
    assert.equal(new URL(url).pathname, "/v1/sessions/current");
    assert.equal(options.method, "DELETE");
    assert.equal(options.headers.Authorization, "Bearer " + bearer);
    return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
  }, async () => revokeVerifiedIdentitySession(origin, bearer));
  // A no-body 204 without no-store cannot verify owner revocation, but the
  // DELETE may already have committed: keep the outcome unknown.
  await withFetch(async () => new Response(null, { status: 204 }),
    () => rejectsAs(() => revokeVerifiedIdentitySession(origin, bearer), 502, "OPERATION_RESULT_UNKNOWN"));
});

test("role-host browser phone challenge admits only anonymous transport to Identity", async () => {
  const owner = "http://identity.bthwani.localhost:3211";
  const phone = "+967770000033";
  const ticket = "a".repeat(48);
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  let calls = 0;
  try {
    await withFetch(async (url, options) => {
      calls++;
      assert.equal(url, owner + "/v1/customer-auth/phone-challenges");
      assert.equal(options.method, "POST");
      assert.equal(options.credentials, "omit");
      assert.equal(options.redirect, "error");
      assert.equal(options.headers.Authorization, undefined);
      assert.deepEqual(JSON.parse(options.body), { phone });
      return response({ ticket }, 201);
    }, async () => {
      for (const role of ["customer", "merchant", "captain"]) {
        Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://" + role + ".bthwani.localhost:8081" } });
        assert.equal(await issueCustomerPhoneChallenge(owner, phone), ticket);
        await rejectsAs(() => verifyCustomerPhoneChallenge(owner, ticket, "123456"), 0, "IDENTITY_ENDPOINT_UNSAFE");
        await rejectsAs(() => readVerifiedIdentitySession(owner, bearer), 0, "IDENTITY_ENDPOINT_UNSAFE");
      }
      for (const app of ["http://operator.bthwani.localhost:13000", "http://evil.bthwani.localhost:8081",
        "http://customer.bthwani.localhost.evil.invalid:8081", "http://localhost:8081", "http://customer.bthwani.localhost:3211"]) {
        Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: app } });
        await rejectsAs(() => issueCustomerPhoneChallenge(owner, phone), 0, "IDENTITY_ENDPOINT_UNSAFE");
      }
      Reflect.deleteProperty(globalThis, "location");
      await rejectsAs(() => issueCustomerPhoneChallenge(owner, phone), 0, "IDENTITY_ENDPOINT_UNSAFE");
      Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://captain.bthwani.localhost:8083" } });
      for (const bad of [owner + "/", owner + "/other", "http://identity.bthwani.localhost:03211",
        "http://identity.bthwani.localhost:0", "http://dsh.bthwani.localhost:3211", "http://identity.bthwani.localhost.evil.invalid:3211"]) {
        await rejectsAs(() => issueCustomerPhoneChallenge(bad, phone), 0, "IDENTITY_ENDPOINT_UNSAFE");
      }
      await rejectsAs(() => readVerifiedIdentitySession("https://identity.bthwani.localhost:3211", bearer), 0, "IDENTITY_ENDPOINT_UNSAFE");
      await rejectsAs(() => issueCustomerPhoneChallenge("https://identity.bthwani.localhost:3211", phone), 0, "IDENTITY_ENDPOINT_UNSAFE");
      assert.equal(calls, 3);
    });
  } finally {
    if (previous) Object.defineProperty(globalThis, "location", previous);
    else Reflect.deleteProperty(globalThis, "location");
  }
});
test("browser session commands constrain the owner family even for the same actor", async () => {
  const owner = "http://identity.bthwani.localhost:3211";
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://customer.bthwani.localhost:8081" } });
  const familyId = "01234567-89ab-4def-8123-456789abcdef";
  const otherFamily = "11234567-89ab-4def-8123-456789abcdef";
  const session = principal();
  const current = { enabled: true, renewalRequired: true, session, familyId };
  const client = createBrowserIdentitySession(owner, "customer");
  const signal = new AbortController().signal;
  try {
    await withFetch(async (_url, options) => {
      assert.equal(options.method, "GET");
      assert.equal(options.credentials, "include");
      return response(current);
    }, async () => {
      const observed = await client.observe(signal);
      assert.equal(observed.session.familyId, familyId);
      const stale = { actorId: session.actorId, familyId: otherFamily };
      await rejectsAs(() => client.renew(signal, stale), 409, "SESSION_CONTEXT_CHANGED");
      await rejectsAs(() => client.leave(signal, stale), 409, "SESSION_CONTEXT_CHANGED");
    });
    await withFetch(async (url, options) => {
      if (options.method === "GET") return response(current);
      assert.equal(url, owner + "/v1/browser/sessions/refresh");
      assert.equal(options.headers["X-Session-Context"], session.role + ":" + encodeURIComponent(session.actorId) + ":" + familyId);
      return response({ ...current, renewalRequired: false, familyId: otherFamily });
    }, () => rejectsAs(() => client.renew(signal, { actorId: session.actorId, familyId }), 502, "OPERATION_RESULT_UNKNOWN"));
  } finally {
    if (previous) Object.defineProperty(globalThis, "location", previous);
    else Reflect.deleteProperty(globalThis, "location");
  }
});

test("initial browser entry settles definitively denied renewal for every role without manual logout", async () => {
  const origin = "http://identity.bthwani.localhost:3211";
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  const guest = { enabled: true, renewalRequired: false, session: null, familyId: null };
  try {
    for (const role of ["customer", "merchant", "captain", "operator"]) {
      Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: role === "operator" ? "http://localhost:13000" : "http://" + role + ".bthwani.localhost:8081" } });
      const client = createBrowserIdentitySession(origin, role);
      const signal = new AbortController().signal;
      const calls = [];
      await withFetch(async (_url, options) => {
        calls.push(options.method);
        if (calls.length === 1) return response({ ...guest, renewalRequired: true });
        if (calls.length === 2) return response({ error: "UNAUTHORIZED" }, 401);
        assert.equal(calls.length, 3);
        return response(guest);
      }, async () => assert.deepEqual(await client.renew(signal), { enabled: true, session: null, renewalRequired: false }));
      assert.deepEqual(calls, ["GET", "POST", "GET"]);
    }
  } finally {
    if (previous) Object.defineProperty(globalThis, "location", previous);
    else Reflect.deleteProperty(globalThis, "location");
  }
});

test("browser renewal never reports guest on unknown, changed, or still installed state", async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://customer.bthwani.localhost:8081" } });
  const guest = { enabled: true, renewalRequired: false, session: null, familyId: null };
  const client = createBrowserIdentitySession("http://identity.bthwani.localhost:3211", "customer");
  try {
    for (const [status, body, after] of [
      [401, { error: "UNAUTHORIZED" }, { ...guest, renewalRequired: true }],
      [401, { error: "UNAUTHORIZED" }, { ...guest, session: principal(), familyId: "01234567-89ab-4def-8123-456789abcdef" }],
      [503, { error: "OWNER_UNAVAILABLE" }, null],
      [409, { error: "SESSION_CONTEXT_CHANGED" }, null],
    ]) {
      const calls = [];
      await withFetch(async (_url, options) => {
        calls.push(options.method);
        if (calls.length === 1) return response({ ...guest, renewalRequired: true });
        if (calls.length === 2) return response(body, status);
        assert.ok(after);
        return response(after);
      }, () => assert.rejects(client.renew(new AbortController().signal)));
      assert.deepEqual(calls, after ? ["GET", "POST", "GET"] : ["GET", "POST"]);
    }
  } finally {
    if (previous) Object.defineProperty(globalThis, "location", previous);
    else Reflect.deleteProperty(globalThis, "location");
  }
});
test("browser cart grant admits only the exact contracted owner refusal", async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://customer.bthwani.localhost:8081" } });
  const session = principal();
  const familyId = "01234567-89ab-4def-8123-456789abcdef";
  const client = createBrowserIdentitySession("http://identity.bthwani.localhost:3211", "customer");
  const signal = new AbortController().signal;
  try {
    for (const [status, body, expectedStatus, expectedCode] of [
      [400, { error: "INVALID_REQUEST" }, 400, "INVALID_REQUEST"],
      [401, { error: "UNAUTHORIZED" }, 401, "UNAUTHORIZED"],
      [403, { error: "FORBIDDEN" }, 403, "FORBIDDEN"],
      [409, { error: "SESSION_CONTEXT_CHANGED" }, 409, "SESSION_CONTEXT_CHANGED"],
      [409, { error: "CONFLICT" }, 502, "OPERATION_RESULT_UNKNOWN"],
      [409, { error: "SESSION_CONTEXT_CHANGED", extra: true }, 502, "OPERATION_RESULT_UNKNOWN"],
      [400, { error: "SESSION_CONTEXT_CHANGED" }, 502, "OPERATION_RESULT_UNKNOWN"],
      [503, { error: "OWNER_UNAVAILABLE" }, 503, "OPERATION_RESULT_UNKNOWN"],
    ]) {
      let calls = 0;
      await withFetch(async (_url, options) => {
        calls++;
        if (options.method === "GET") return response({ enabled: true, renewalRequired: false, session, familyId });
        assert.equal(options.method, "POST");
        assert.equal(options.headers["X-Session-Context"], "customer:" + session.actorId + ":" + familyId);
        return response(body, status);
      }, () => rejectsAs(() => client.authorizeOwner(signal, { actorId: session.actorId, familyId }, "listCurrentCustomerCarts"), expectedStatus, expectedCode));
      assert.equal(calls, 2);
    }
  } finally {
    if (previous) Object.defineProperty(globalThis, "location", previous);
    else Reflect.deleteProperty(globalThis, "location");
  }
});

test("browser family commands capture the initiating context before waiting for the native lock", async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://customer.bthwani.localhost:8081" } });
  t.after(() => previous ? Object.defineProperty(globalThis, "location", previous) : Reflect.deleteProperty(globalThis, "location"));
  const familyId = "01234567-89ab-4def-8123-456789abcdef";
  const otherFamily = "11234567-89ab-4def-8123-456789abcdef";
  const session = principal();
  const signal = new AbortController().signal;
  const client = createBrowserIdentitySession("http://identity.bthwani.localhost:3211", "customer");
  for (const operation of ["observe", "renew", "leave", "authorizeOwner"]) {
    const expected = { actorId: session.actorId, familyId };
    let calls = 0;
    await withFetch(async (_url, options) => {
      calls++;
      assert.equal(options.method, "GET");
      expected.familyId = otherFamily;
      return response({ enabled: true, session, familyId: otherFamily, renewalRequired: true });
    }, () => rejectsAs(() => client[operation](signal, expected, ...(operation === "authorizeOwner" ? ["listCurrentCustomerCarts"] : [])), 409, "SESSION_CONTEXT_CHANGED"));
    assert.equal(calls, 1);
  }
});

test("browser grant admission distinguishes unavailable Identity from an absent or expired family before dispatch", async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://customer.bthwani.localhost:8081" } });
  t.after(() => previous ? Object.defineProperty(globalThis, "location", previous) : Reflect.deleteProperty(globalThis, "location"));
  const client = createBrowserIdentitySession("http://identity.bthwani.localhost:3211", "customer");
  const session = principal();
  const familyId = "01234567-89ab-4def-8123-456789abcdef";
  const expected = { actorId: session.actorId, familyId };
  const signal = new AbortController().signal;
  for (const [state, status, code] of [
    [{ enabled: false, session: null, familyId: null, renewalRequired: false }, 503, "OWNER_UNAVAILABLE"],
    [{ enabled: true, session: null, familyId: null, renewalRequired: false }, 409, "SESSION_CONTEXT_CHANGED"],
    [{ enabled: true, session, familyId, renewalRequired: true }, 409, "SESSION_CONTEXT_CHANGED"],
  ]) {
    let observations = 0;
    await withFetch(async (_url, options) => {
      assert.equal(options.method, "GET");
      observations++;
      return response(state);
    }, () => rejectsAs(() => client.authorizeOwner(signal, expected, "getCurrentCustomerWalletBalance"), status, code));
    assert.equal(observations, 1);
  }
});

test("browser grant receipts cannot extend the observed family or thirty-second grant lifetime", async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://customer.bthwani.localhost:8081" } });
  t.after(() => previous ? Object.defineProperty(globalThis, "location", previous) : Reflect.deleteProperty(globalThis, "location"));
  const familyId = "01234567-89ab-4def-8123-456789abcdef";
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  const client = createBrowserIdentitySession("http://identity.bthwani.localhost:3211", "customer");
  const signal = new AbortController().signal;
  const grant = Buffer.alloc(68, 9).toString("base64url");
  for (const [sessionMs, grantMs, valid] of [[60000, 30000, true], [60000, 30001, false], [10000, 10001, false], [10000, 10000, true], [60000, 0, false]]) {
    const session = { ...principal(), sessionExpiresAt: new Date(now + sessionMs).toISOString() };
    const receipt = { grant, expiresAt: new Date(now + grantMs).toISOString() };
    await withFetch(async (_url, options) => options.method === "GET"
      ? response({ enabled: true, session, familyId, renewalRequired: false }) : response(receipt), async () => {
      const call = () => client.authorizeOwner(signal, { actorId: session.actorId, familyId }, "listCurrentCustomerCarts");
      if (valid) assert.deepEqual(await call(), { grant, expiresAt: now + grantMs });
      else await rejectsAs(call, 502, "OWNER_RESPONSE_INVALID");
    });
  }
});

test("phone client rejects noncanonical input before any owner dispatch", async () => {
  const ticket = "a".repeat(48);
  await withFetch(async () => assert.fail("invalid phone proof dispatched"), async () => {
    for (const phone of [null, undefined, 770000001, [], {}, "", "770000001", "+967790000001",
      " +967770000001", "+967770000001 ", "+967٧٧٠٠٠٠٠٠١", "+967770000001\n"]) {
      await rejectsAs(() => issueCustomerPhoneChallenge(origin, phone), 400, "INVALID_REQUEST");
    }
    for (const bad of [null, undefined, 123, [], {}, "", "a".repeat(47), "a".repeat(49), "A".repeat(48),
      ticket + "\n"]) {
      await rejectsAs(() => verifyCustomerPhoneChallenge(origin, bad, "123456"), 400, "INVALID_REQUEST");
    }
    for (const code of [null, undefined, 123456, [], {}, "", "12345", "1234567", "١٢٣٤٥٦", "123456\n", " 123456", "123456 ", "12345\u0000"]) {
      assert.equal(isIdentityPhoneCode(code), false);
      await rejectsAs(() => verifyCustomerPhoneChallenge(origin, ticket, code), 400, "INVALID_REQUEST");
    }
  });
  for (const code of ["000000", "012345", "999999"]) assert.equal(isIdentityPhoneCode(code), true);
  for (const value of [null, undefined, 1, [], {}]) assert.equal(normalizeYemeniMobile(value), undefined);
});

test("phone client admits only one own canonical ticket field", () => {
  const ticket = "a".repeat(48);
  assert.equal(parseCustomerPhoneChallenge({ ticket }), ticket);
  const nullPrototype = Object.assign(Object.create(null), { ticket });
  assert.equal(parseCustomerPhoneChallenge(nullPrototype), ticket);
  const inherited = Object.assign(Object.create({ ticket }), { unrelated: true });
  const array = Object.assign([], { ticket });
  for (const bad of [null, undefined, [], {}, array, inherited, { ticket, extra: true },
    { ticket: 1 }, { ticket: "" }, { ticket: "A".repeat(48) }, { ticket: ticket + "\n" }]) {
    assert.throws(() => parseCustomerPhoneChallenge(bad), error => error instanceof IdentityClientError &&
      error.status === 502 && error.code === "OPERATION_RESULT_UNKNOWN");
  }
});

const roleOperations = [
  { role: "Merchant", phase: "admission", path: "/v1/actors/me/merchant-role", status: 201,
    invoke: admitCurrentCustomerAsMerchant, denials: [[403, "VERIFICATION_REQUIRED"], [409, "ALREADY_PROVISIONED"]] },
  { role: "Merchant", phase: "re-entry", path: "/v1/actors/me/merchant-session", status: 200,
    invoke: resumeCurrentCustomerMerchantSession, denials: [[403, "MERCHANT_NOT_ACTIVE"]] },
  { role: "Captain", phase: "admission", path: "/v1/actors/me/captain-role", status: 201,
    invoke: admitCurrentCustomerAsCaptain, denials: [[403, "VERIFICATION_REQUIRED"], [403, "CAPTAIN_NOT_APPROVED"], [409, "ALREADY_PROVISIONED"]] },
  { role: "Captain", phase: "re-entry", path: "/v1/actors/me/captain-session", status: 200,
    invoke: resumeCurrentCustomerCaptainSession, denials: [[403, "CAPTAIN_NOT_APPROVED"], [403, "CAPTAIN_NOT_ACTIVE"]] },
];

for (const { role, phase, path, status, invoke, denials } of roleOperations) {
  test(role + " " + phase + " uses only its canonical owner route and exact issued credential", async () => {
    const issued = admission();
    let requests = 0;
    await withFetch(async (url, options) => {
      requests++;
      assert.equal(new URL(url).pathname, path);
      assert.equal(new URL(url).search, "");
      assert.equal(options.method, "POST");
      assert.equal(options.headers.Authorization, "Bearer " + bearer);
      assert.equal(options.headers.Accept, "application/json");
      assert.equal(options.headers["Cache-Control"], "no-store");
      assert.equal(options.credentials, "omit");
      assert.equal(options.redirect, "error");
      assert.equal(options.cache, "no-store");
      assert.equal("body" in options, false);
      return response(issued, status);
    }, async () => assert.deepEqual(await invoke(origin, bearer), issued));
    assert.equal(requests, 1);
  });

  test(role + " " + phase + " rejects malformed or unverified receipts without retry", async () => {
    const issued = admission();
    const cases = [
      [null, status], [[], status], [{}, status],
      [{ ...issued, accessToken: "short" }, status],
      [{ ...issued, sessionExpiresAt: "2035-01-01" }, status],
      [{ ...issued, sessionExpiresAt: new Date(Date.now() - 1000).toISOString() }, status],
      [{ ...issued, walletBalance: 10000 }, status],
      [{ ...issued, storeAccess: "superuser" }, status],
      [{ ...issued, actorId: "unverified" }, status],
      [{ ...issued, role: "operator" }, status],
      [issued, status === 201 ? 200 : 201],
    ];
    for (const [value, replyStatus] of cases) {
      let requests = 0;
      await withFetch(async () => {
        requests++;
        return response(value, replyStatus);
      }, () => rejectsAs(() => invoke(origin, bearer), 502, "OPERATION_RESULT_UNKNOWN"));
      assert.equal(requests, 1);
    }
  });

  test(role + " " + phase + " preserves owner denial and uncertainty without replay", async () => {
    for (const [replyStatus, code] of [[400, "INVALID_REQUEST"], [401, "UNAUTHORIZED"], ...denials, [503, "OWNER_UNAVAILABLE"]]) {
      let requests = 0;
      await withFetch(async () => {
        requests++;
        return response({ error: code }, replyStatus);
      }, () => rejectsAs(() => invoke(origin, bearer), replyStatus,
        replyStatus === 503 ? "OPERATION_RESULT_UNKNOWN" : code));
      assert.equal(requests, 1);
    }
    const signal = new AbortController();
    signal.abort();
    await withFetch(async () => assert.fail("cancelled admission dispatched"),
      () => rejectsAs(() => invoke(origin, bearer, signal.signal), 0, "OPERATION_RESULT_UNKNOWN"));
    let requests = 0;
    await withFetch(async () => {
      requests++;
      throw new Error("synthetic transport outage");
    }, () => rejectsAs(() => invoke(origin, bearer), 0, "OPERATION_RESULT_UNKNOWN"));
    assert.equal(requests, 1);
  });
}

test("owner error codes are allowlisted and cannot expose raw private server data", async () => {
  for (const [status, code] of [[401, "UNAUTHORIZED"], [403, "VERIFICATION_REQUIRED"], [409, "ALREADY_PROVISIONED"]]) {
    await withFetch(async () => response({ error: code }, status),
      () => rejectsAs(() => admitCurrentCustomerAsMerchant(origin, bearer), status, code));
  }
  await withFetch(async () => response({ error: "DATABASE_PASSWORD_EXPOSED" }, 401),
    () => rejectsAs(() => readVerifiedIdentitySession(origin, bearer), 502, "OWNER_RESPONSE_INVALID"));
  await withFetch(async () => new Response("private stack trace", { status: 503 }),
    () => rejectsAs(() => readVerifiedIdentitySession(origin, bearer), 503, "OWNER_REQUEST_FAILED"));
  await withFetch(async () => new Response("unavailable", { status: 503 }),
    () => rejectsAs(() => admitCurrentCustomerAsMerchant(origin, bearer), 503, "OPERATION_RESULT_UNKNOWN"));
});

test("protected owner reads fail closed on uncacheable JSON and oversized responses", async () => {
  for (const headers of [
    { "Content-Type": "text/html" },
    { "Content-Type": "application/json", "Cache-Control": "public" },
    { "Content-Type": "application/json", "Cache-Control": "no-store-unsafe" },
  ]) {
    await withFetch(async () => response(principal(), 200, headers),
      () => rejectsAs(() => readVerifiedIdentitySession(origin, bearer), 502, "OWNER_RESPONSE_INVALID"));
  }
  await withFetch(async () => new Response(JSON.stringify(principal()), {
    status: 200, headers: { "Content-Type": "application/json" },
  }), () => rejectsAs(() => readVerifiedIdentitySession(origin, bearer), 502, "OWNER_RESPONSE_INVALID"));
  await withFetch(async () => response(principal(), 200, { "Content-Length": "50000" }),
    () => rejectsAs(() => readVerifiedIdentitySession(origin, bearer), 502, "OWNER_RESPONSE_INVALID"));
  await withFetch(async () => new Response(JSON.stringify(principal()) + " ".repeat(17_000), {
    status: 200,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  }), () => rejectsAs(() => readVerifiedIdentitySession(origin, bearer), 502, "OWNER_RESPONSE_INVALID"));
});

test("network and timeout failures do not manufacture a completed Identity operation", async () => {
  await withFetch(async () => { throw new Error("socket closed: sensitive"); },
    () => rejectsAs(() => readVerifiedIdentitySession(origin, bearer), 0, "OWNER_NETWORK_UNAVAILABLE"));
  await withFetch(async () => { throw new Error("connection reset"); },
    () => rejectsAs(() => admitCurrentCustomerAsMerchant(origin, bearer), 0, "OPERATION_RESULT_UNKNOWN"));
});

test("cancelled or stale readback never revives an old Identity session or rotates a Merchant credential", async () => {
  const controller = new AbortController();
  await withFetch(async (_url, options) => {
    assert.equal(options.signal.aborted, false);
    controller.abort();
    assert.equal(options.signal.aborted, true);
    return response(principal());
  }, () => rejectsAs(() => readVerifiedIdentitySession(origin, bearer, controller.signal),
    0, "OWNER_RESPONSE_STALE"));
  const another = new AbortController();
  await withFetch(async () => {
    another.abort();
    return response(admission(), 201);
  }, () => rejectsAs(() => admitCurrentCustomerAsMerchant(origin, bearer, another.signal),
    0, "OPERATION_RESULT_UNKNOWN"));
});

test("Identity revocation never classifies an uncertain DELETE as an ordinary read outage", async () => {
  await withFetch(async () => { throw new Error("connection lost after revocation"); },
    () => rejectsAs(() => revokeVerifiedIdentitySession(origin, bearer), 0, "OPERATION_RESULT_UNKNOWN"));
  await withFetch(async () => response({ error: "OWNER_UNAVAILABLE" }, 503),
    () => rejectsAs(() => revokeVerifiedIdentitySession(origin, bearer), 503, "OPERATION_RESULT_UNKNOWN"));
  await withFetch(async () => response({ unexpected: true }, 200),
    () => rejectsAs(() => revokeVerifiedIdentitySession(origin, bearer), 502, "OPERATION_RESULT_UNKNOWN"));
  await withFetch(async () => new Response(null, { status: 204 }),
    () => rejectsAs(() => revokeVerifiedIdentitySession(origin, bearer), 502, "OPERATION_RESULT_UNKNOWN"));
  const controller = new AbortController();
  await withFetch(async () => {
    controller.abort();
    return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
  }, () => rejectsAs(() => revokeVerifiedIdentitySession(origin, bearer, controller.signal),
    0, "OPERATION_RESULT_UNKNOWN"));
});

test("late Identity denial must not sign out a replacement account or confirm a cancelled POST", async () => {
  const current = new AbortController();
  const denied = new Response(new ReadableStream({ pull(stream) { current.abort(); stream.enqueue(new TextEncoder().encode(JSON.stringify({ error: "UNAUTHORIZED" }))); stream.close(); } }, { highWaterMark: 0 }), {
    status: 401,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "WWW-Authenticate": 'Bearer realm="identity"' },
  });
  await withFetch(async () => denied,
    () => rejectsAs(() => readVerifiedIdentitySession(origin, bearer, current.signal),
      0, "OWNER_RESPONSE_STALE"));

  const cancelledPost = new AbortController();
  const failed = new Response(new ReadableStream({ pull(stream) { cancelledPost.abort(); stream.enqueue(new TextEncoder().encode(JSON.stringify({ error: "VERIFICATION_REQUIRED" }))); stream.close(); } }, { highWaterMark: 0 }), {
    status: 403,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
  await withFetch(async () => failed,
    () => rejectsAs(() => admitCurrentCustomerAsMerchant(origin, bearer, cancelledPost.signal),
      0, "OPERATION_RESULT_UNKNOWN"));
});

test("malformed successful Identity POST responses never certify that a mutation did not commit", async () => {
  let requests = 0;
  await withFetch(async (_url, options) => {
    requests++;
    assert.equal(options.method, "POST");
    return response({ ticket: "malformed-proof-ticket" }, 201);
  }, async () => {
    await rejectsAs(() => issueCustomerPhoneChallenge(origin, "+967770000033"),
      502, "OPERATION_RESULT_UNKNOWN");
  });
  assert.equal(requests, 1, "the client must not silently send the SMS challenge twice");

  await withFetch(async (_url, options) => {
    requests++;
    assert.equal(options.method, "POST");
    return response({ ...admission(), accessToken: "invalid-issued-token" });
  }, async () => {
    await rejectsAs(() => verifyCustomerPhoneChallenge(origin, "a".repeat(48), "123456"),
      502, "OPERATION_RESULT_UNKNOWN");
  });
  assert.equal(requests, 2, "a consumed proof must not be replayed after an invalid owner reply");
});

test("Persistent Identity lifecycle uses isolated owner paths, exact secret schemas and no browser cookies",async()=>{
  const refresh=Buffer.alloc(32,35).toString("base64url");
  const newer=Buffer.alloc(32,36).toString("base64url");
  const familyId = "01234567-89ab-4def-8123-456789abcdef";
  const context = { actorId: "actor-123", role: "customer", familyId };
  const durableExpiry=new Date(Date.now()+30*24*60*60_000).toISOString();
  const verifyRequest=(url,opts,path,method,token)=>{
    assert.equal(new URL(url).pathname,path);
    assert.equal(opts.method,method);
    assert.equal(opts.headers.Authorization,"Bearer "+token);
    assert.equal(opts.credentials,"omit");
    assert.equal(opts.cache,"no-store");
    assert.equal("body" in opts,false);
    assert.equal(opts.headers["X-Session-Context"], path.endsWith("/refresh") ? `customer:actor-123:${familyId}` : undefined);
  };
  await withFetch(async (url,opts)=>{
    verifyRequest(url,opts,"/v1/sessions/persistent","POST",bearer);
    return response({familyId,refreshToken:refresh,refreshExpiresAt:durableExpiry},201);
  },async()=>assert.deepEqual(await establishPersistentIdentitySession(origin,bearer),
    {familyId,refreshToken:refresh,refreshExpiresAt:durableExpiry}));
  const rotated={familyId,accessToken:rotatedBearer,sessionExpiresAt:expires(),refreshToken:newer,refreshExpiresAt:durableExpiry};
  await withFetch(async(url,opts)=>{
    verifyRequest(url,opts,"/v1/sessions/refresh","POST",refresh);
    return response(rotated);
  },async()=>assert.deepEqual(await rotatePersistentIdentitySession(origin,refresh,context),rotated));
  await withFetch(async(url,opts)=>{
    verifyRequest(url,opts,"/v1/sessions/refresh","DELETE",newer);
    return new Response(null,{status:204,headers:{"Cache-Control":"no-store"}});
  },async()=>assert.equal(await revokePersistentIdentitySession(origin,newer,context),undefined));
  for (const malformed of [
    {...rotated,debug:"actor"},
    {...rotated,familyId:"11234567-89ab-4def-8123-456789abcdef"},
    {...rotated,refreshToken:"forged"},
    {...rotated,refreshExpiresAt:new Date(Date.now()-100).toISOString()},
    {...rotated,sessionExpiresAt:"today"},
  ]){
    await withFetch(async()=>response(malformed),()=>
      rejectsAs(()=>rotatePersistentIdentitySession(origin,refresh,context),502,"OPERATION_RESULT_UNKNOWN"));
  }
  await withFetch(async()=>response({error:"UNAUTHORIZED"},401),
    ()=>rejectsAs(()=>rotatePersistentIdentitySession(origin,refresh,context),401,"UNAUTHORIZED"));
});

test("background cancellation cannot discard an acknowledged persistent rotation", async () => {
  const controller = new AbortController();
  const refresh = Buffer.alloc(32, 35).toString("base64url");
  const newer = Buffer.alloc(32, 36).toString("base64url");
  const context = familyContext();
  const rotated = { ...admission(), familyId, refreshToken: newer, refreshExpiresAt: expires() };
  let prepared = false;
  let committed = null;
  let rotations = 0;
  await withFetch(async (url, options) => {
    const path = new URL(url).pathname;
    if (path === "/v1/sessions/current") {
      if (options.headers.Authorization === "Bearer " + rotatedBearer) {
        assert.equal(options.signal.aborted, false);
        return response(persistentPrincipal());
      }
      assert.equal(options.headers.Authorization, "Bearer " + bearer);
      return response({ error: "UNAUTHORIZED" }, 401);
    }
    assert.equal(path, "/v1/sessions/refresh");
    assert.equal(options.method, "POST");
    assert.equal(prepared, true);
    rotations++;
    controller.abort();
    return response(rotated);
  }, async () => {
    await rejectsAs(() => readPersistentIdentityRole(origin, bearer, refresh, "customer",
      controller.signal, async () => { prepared = true; }, async (credentials, previous, rotatedFlag) => {
        assert.equal(previous, bearer);
        assert.equal(rotatedFlag, true);
        committed = credentials;
        return true;
      }, principal().actorId, familyId), 0, "OWNER_RESPONSE_STALE");
    assert.deepEqual(committed, { accessToken: rotatedBearer, refreshToken: newer, familyId, actorId: "actor-123", role: "customer" });
    assert.equal(rotations, 1);
  });
});

async function expectPromptCancellation(call, started, controller, code, release) {
  let outcome;
  const pending = call().then(value => { outcome = { value }; }, error => { outcome = { error }; });
  await started;
  controller.abort();
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(outcome, "aborted Identity request must settle before the bridge");
    assert.ok(outcome.error instanceof IdentityClientError);
    assert.equal(outcome.error.status, 0);
    assert.equal(outcome.error.code, code);
  } finally { release(); await pending; }
}

test("non-cooperative Identity headers cancel and allow a successor", async () => {
  const controller = new AbortController(), stalled = Promise.withResolvers(), started = Promise.withResolvers();
  let ownerSignal;
  let calls = 0;
  await withFetch((_url, opts) => {
    calls++;
    if (calls === 1) { ownerSignal = opts.signal; assert.equal(ownerSignal.aborted, false); started.resolve(); return stalled.promise; }
    return Promise.resolve(response(principal()));
  }, async () => {
    await expectPromptCancellation(() => readPersistentIdentityRole(origin, bearer, rotatedBearer, "customer",
      controller.signal, async () => assert.fail("must not rotate"), async () => assert.fail("must not commit")),
      started.promise, controller, "OWNER_RESPONSE_STALE", () => stalled.resolve(response(principal())));
    assert.equal(ownerSignal.aborted, true);
    assert.equal((await readVerifiedIdentitySession(origin, bearer)).actorId, "actor-123");
    assert.equal(calls, 2);
  });
});

for (const status of [200, 401]) {
  test(`non-cooperative Identity body cancellation: ${status}`, async () => {
    const controller = new AbortController(), stalled = Promise.withResolvers(), started = Promise.withResolvers();
    let cancelled = false;
    const res = new Response(new ReadableStream({ pull() { started.resolve(); return stalled.promise; }, cancel() { cancelled = true; } }, { highWaterMark: 0 }), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...(status === 401 ? {"WWW-Authenticate": 'Bearer realm="identity"'} : {}) } });
    await withFetch(async () => res, () => expectPromptCancellation(
      () => readVerifiedIdentitySession(origin, bearer, controller.signal), started.promise, controller,
      "OWNER_RESPONSE_STALE", () => stalled.reject(new Error("late bridge failure"))));
    assert.equal(cancelled, true);
    assert.equal(res.body.locked, false);
  });
}

test("non-cooperative Identity POST remains unknown and is not retried", async () => {
  const controller = new AbortController(), stalled = Promise.withResolvers(), started = Promise.withResolvers();
  let calls = 0;
  await withFetch((_url, opts) => { calls++; assert.equal(opts.method, "POST"); started.resolve(); return stalled.promise; },
    () => expectPromptCancellation(() => admitCurrentCustomerAsMerchant(origin, bearer, controller.signal),
      started.promise, controller, "OPERATION_RESULT_UNKNOWN", () => stalled.resolve(response(admission(), 201))));
  assert.equal(calls, 1);
});

test("pre-cancelled Identity operations never dispatch", async () => {
  const controller = new AbortController(); controller.abort();
  let calls = 0;
  await withFetch(async () => { calls++; return response(principal()); }, async () => {
    await rejectsAs(() => readVerifiedIdentitySession(origin, bearer, controller.signal), 0, "OWNER_RESPONSE_STALE");
    await rejectsAs(() => admitCurrentCustomerAsMerchant(origin, bearer, controller.signal), 0, "OPERATION_RESULT_UNKNOWN");
    assert.equal(calls, 0);
  });
});

test("Identity removes its abort listeners after completion", async () => {
  const signal = new AbortController().signal;
  const add = signal.addEventListener.bind(signal), remove = signal.removeEventListener.bind(signal);
  const active = new Set();
  signal.addEventListener = (name, fn, opts) => { if (name === "abort") active.add(fn); add(name, fn, opts); };
  signal.removeEventListener = (name, fn, opts) => { if (name === "abort") active.delete(fn); remove(name, fn, opts); };
  const expected = principal();
  await withFetch(async () => response(expected), async () => {
    assert.deepEqual(await readVerifiedIdentitySession(origin, bearer, signal), expected);
    assert.equal(active.size, 0);
  });
});

test("persistent enrollment never returns the superseded session after rejected storage handoff", async () => {
  const refresh = Buffer.alloc(32, 39).toString("base64url");
  const observed = [];
  let reads = 0;
  await withFetch(async (url, options) => {
    const path = new URL(url).pathname;
    observed.push([options.method, path, options.headers.Authorization]);
    if (path === "/v1/sessions/current") return response(++reads === 1 ? principal() : persistentPrincipal());
    if (path === "/v1/sessions/persistent") return response({ familyId, refreshToken: refresh, refreshExpiresAt: expires() }, 201);
    return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
  }, async () => {
    await rejectsAs(() => readPersistentIdentityRole(origin, bearer, null, "customer",
      new AbortController().signal, async () => assert.fail("unexpected rotation"), async () => false),
    0, "OWNER_RESPONSE_STALE");
  });
  assert.deepEqual(observed, [
    ["GET", "/v1/sessions/current", "Bearer " + bearer],
    ["POST", "/v1/sessions/persistent", "Bearer " + bearer],
    ["GET", "/v1/sessions/current", "Bearer " + bearer],
    ["DELETE", "/v1/sessions/refresh", "Bearer " + refresh],
  ]);
});

test("persistent enrollment interrupted after dispatch rejects a cancelled view", async () => {
  const controller = new AbortController();
  let requests = 0;
  await withFetch(async (url) => {
    requests++;
    if (new URL(url).pathname === "/v1/sessions/current") return response(principal());
    controller.abort();
    throw new Error("interrupted transport");
  }, () => rejectsAs(() => readPersistentIdentityRole(origin, bearer, null, "customer", controller.signal,
    async () => assert.fail("unexpected rotation"), async () => assert.fail("unexpected handoff")),
  0, "OWNER_RESPONSE_STALE"));
  assert.equal(requests, 2);
});

for (const rotated of [false, true]) {
  test("uncertain persistent storage write revokes the received credential: rotated=" + rotated, async () => {
    const previous = Buffer.alloc(32, 35).toString("base64url");
    const next = Buffer.alloc(32, 39).toString("base64url");
    const storageFailure = new IdentityClientError(0, "OWNER_RESPONSE_STALE");
    const revoked = [];
    let reads = 0;
    await withFetch(async (url, options) => {
      const path = new URL(url).pathname;
      if (path === "/v1/sessions/current") {
        return rotated && options.headers.Authorization === "Bearer " + bearer ? response({ error: "UNAUTHORIZED" }, 401) :
          response(++reads === 1 && !rotated ? principal() : persistentPrincipal());
      }
      if (options.method === "DELETE") {
        revoked.push(options.headers.Authorization);
        return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
      }
      if (rotated) return response({ ...admission(), familyId, refreshToken: next, refreshExpiresAt: expires() });
      return response({ familyId, refreshToken: next, refreshExpiresAt: expires() }, 201);
    }, () => assert.rejects(() => readPersistentIdentityRole(origin, bearer, rotated ? previous : null, "customer",
      new AbortController().signal, async () => {}, async () => { throw storageFailure; }, principal().actorId, rotated ? familyId : undefined),
    error => error === storageFailure));
    assert.deepEqual(revoked, ["Bearer " + next]);
  });
}

test("optional enrollment outage or conflict preserves only an uncancelled, already verified current session", async () => {
  for (const outcome of ["network", 409, 503]) {
    const current = principal();
    await withFetch(async (url) => {
      if (new URL(url).pathname === "/v1/sessions/current") return response(current);
      if (outcome === "network") throw new Error("unavailable");
      return response({ error: outcome === 409 ? "CONFLICT" : "OWNER_UNAVAILABLE" }, outcome);
    }, async () => assert.deepEqual(await readPersistentIdentityRole(origin, bearer, null, "customer",
      new AbortController().signal, async () => assert.fail("unexpected rotation"),
      async () => assert.fail("unexpected handoff")), { session: current, bearer }));
  }
});

test("successful persistent enrollment acknowledges the exact received refresh credential", async () => {
  const next = Buffer.alloc(32, 39).toString("base64url");
  const current = principal();
  let committed = 0;
  let reads = 0;
  await withFetch(async (url) => new URL(url).pathname === "/v1/sessions/current" ? response(++reads === 1 ? current : { ...current, familyId }) :
    response({ familyId, refreshToken: next, refreshExpiresAt: expires() }, 201), async () => {
    const result = await readPersistentIdentityRole(origin, bearer, null, "customer",
      new AbortController().signal, async () => assert.fail("unexpected rotation"), async (issued, before, rotated) => {
        assert.deepEqual(issued, { accessToken: bearer, refreshToken: next, familyId, actorId: current.actorId, role: "customer" });
        assert.equal(before, bearer);
        assert.equal(rotated, false);
        committed++;
        return true;
      });
    assert.deepEqual(result, { session: { ...current, familyId }, bearer });
  });
  assert.equal(committed, 1);
});


test("fresh access avoids mutation; denied or wrong-role sessions cannot enroll", async () => {
  const refresh = Buffer.alloc(32, 35).toString("base64url");
  const signal = new AbortController().signal;
  const noWrite = async () => assert.fail("unexpected mutation");
  const current = persistentPrincipal();
  const run = (token = refresh) => readPersistentIdentityRole(origin, bearer, token, "customer", signal, noWrite, noWrite, current.actorId, familyId);
  await withFetch(async (_url, options) => {
    assert.equal(options.method, "GET");
    return response(current);
  }, async () => assert.deepEqual(await run(), { session: current, bearer }));
  await withFetch(async () => response({ ...current, role: "merchant" }), () => rejectsAs(run, 403, "FORBIDDEN"));
  await withFetch(async () => response({ error: "UNAUTHORIZED" }, 401), () => rejectsAs(() => run(null), 401, "UNAUTHORIZED"));
  await withFetch(async () => response({ error: "OWNER_UNAVAILABLE" }, 503), () => rejectsAs(run, 503, "OWNER_UNAVAILABLE"));
});

test("owner representation and error classification follow the exact private wire contract", async () => {
  const cases = [
    ["public", false], ["no-store-unsafe", false],
    ['extension="before,no-store,after"', false],
    ['extension="escaped\\",no-store,after"', false],
    ["no-store, public", false], ["no-store=1", false],
    ["no-store, no-store", false], ["no-store", true], ["NO-STORE", true],
  ];
  for (const [cache, accepted] of cases) {
    const headers = { "Cache-Control": cache };
    await withFetch(async (_url, options) => {
      assert.equal(options.headers["Cache-Control"], "no-store");
      return response(principal(), 200, headers);
    }, async () => {
      if (accepted) assert.equal((await readVerifiedIdentitySession(origin, bearer)).actorId, "actor-123");
      else await rejectsAs(() => readVerifiedIdentitySession(origin, bearer), 502, "OWNER_RESPONSE_INVALID");
    });
    await withFetch(async () => response(admission(), 201, headers), async () => {
      if (accepted) assert.equal((await admitCurrentCustomerAsMerchant(origin, bearer)).accessToken, rotatedBearer);
      else await rejectsAs(() => admitCurrentCustomerAsMerchant(origin, bearer), 502, "OPERATION_RESULT_UNKNOWN");
    });
    await withFetch(async () => response({ error: "UNAUTHORIZED" }, 401, headers),
      () => rejectsAs(() => readVerifiedIdentitySession(origin, bearer), accepted ? 401 : 502,
        accepted ? "UNAUTHORIZED" : "OWNER_RESPONSE_INVALID"));
    await withFetch(async () => new Response(null, { status: 204, headers }), async () => {
      if (accepted) await revokeVerifiedIdentitySession(origin, bearer);
      else await rejectsAs(() => revokeVerifiedIdentitySession(origin, bearer), 502, "OPERATION_RESULT_UNKNOWN");
    });
  }
});

test("definitive enrollment denial and malformed receipts cannot return an old session", async () => {
  const cases = [
    [401, { error: "UNAUTHORIZED" }, 401, "UNAUTHORIZED"],
    [201, null, 502, "OPERATION_RESULT_UNKNOWN"],
    [201, [], 502, "OPERATION_RESULT_UNKNOWN"],
    [201, "invalid", 502, "OPERATION_RESULT_UNKNOWN"],
    [201, { refreshToken: 42, refreshExpiresAt: expires() }, 502, "OPERATION_RESULT_UNKNOWN"],
    [201, { refreshToken: bearer }, 502, "OPERATION_RESULT_UNKNOWN"],
  ];
  for (const [status, body, expectedStatus, expectedCode] of cases) {
    const signal = new AbortController().signal;
    const calls = [];
    await withFetch(async (url, options) => {
      const path = new URL(url).pathname;
      calls.push([options.method, path]);
      return path === "/v1/sessions/current" ? response(principal()) : response(body, status);
    }, () => rejectsAs(() => readPersistentIdentityRole(origin, bearer, null, "customer", signal,
      async () => assert.fail("unexpected rotation"), async () => assert.fail("unexpected handoff")),
    expectedStatus, expectedCode));
    assert.equal(calls.length, 2);
    assert.deepEqual(calls.map(([method]) => method), ["GET", "POST"]);
  }
});
test("an acknowledged enrollment cannot expose an aborted or expired session", async () => {
  const next = Buffer.alloc(32, 39).toString("base64url");
  for (const reason of ["cancel", "expire"]) {
    const controller = new AbortController();
    const current = principal();
    let reads = 0;
    const realNow = Date.now;
    try {
      await withFetch(async (url) => new URL(url).pathname === "/v1/sessions/current" ? response(++reads === 1 ? current : persistentPrincipal()) :
        response({ familyId, refreshToken: next, refreshExpiresAt: expires() }, 201), () =>
        rejectsAs(() => readPersistentIdentityRole(origin, bearer, null, "customer", controller.signal,
          async () => assert.fail("unexpected rotation"), async () => {
            if (reason === "cancel") controller.abort();
            else Date.now = () => Date.parse(current.sessionExpiresAt) + 1;
            return true;
          }), 0, "OWNER_RESPONSE_STALE"));
    } finally { Date.now = realNow; }
  }
});

test("rotation reads the exact actor and role; disagreement never exposes the result", async () => {
  const previous = Buffer.alloc(32, 35).toString("base64url");
  const next = Buffer.alloc(32, 39).toString("base64url");
  const current = { ...principal(), familyId, sessionExpiresAt: new Date(Date.now() + 30_000).toISOString() };
  for (const result of ["same", "different actor", "different role", "revocation outage", "expired access"]) {
    const valid = ["same", "expired access"].includes(result);
    const verified = { ...principal(), ...(result === "different role" ? { role: "merchant" } :
      valid ? {} : { actorId: "another-actor" }) };
    const trace = [];
    await withFetch(async (url, options) => {
      const path = new URL(url).pathname;
      const auth = options.headers.Authorization;
      if (options.method === "DELETE") {
        trace.push("revoke");
        assert.equal(auth, "Bearer " + next);
        if (result === "revocation outage") throw new Error("owner unavailable");
        return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
      }
      if (path === "/v1/sessions/current") {
        trace.push(auth === "Bearer " + bearer ? "current" : "readback");
        if (auth === "Bearer " + bearer) return result === "expired access" ? response({error:"UNAUTHORIZED"},401) : response(current);
        assert.equal(auth, "Bearer " + rotatedBearer);
        return response({ ...verified, familyId });
      }
      trace.push("rotate");
      assert.equal(auth, "Bearer " + previous);
      assert.equal(options.headers["X-Session-Context"], "customer:" + encodeURIComponent(current.actorId) + ":" + familyId);
      return response({ ...admission(), familyId, refreshToken: next, refreshExpiresAt: expires() });
    }, async () => {
      const run = () => readPersistentIdentityRole(origin, bearer, previous, "customer", new AbortController().signal,
        async () => { trace.push("quarantine"); }, async (issued, before, rotated) => {
          trace.push("handoff");
          assert.equal(issued.refreshToken, next);
          assert.equal(before, bearer);
          assert.equal(rotated, true);
          return true;
        }, current.actorId, familyId);
      if (valid) assert.deepEqual(await run(), { session: { ...verified, familyId }, bearer: rotatedBearer });
      else await rejectsAs(run, 502, "OWNER_RESPONSE_INVALID");
    });
    assert.deepEqual(trace, ["current", "quarantine", "rotate", "readback", ...(valid ? ["handoff", "readback"] : ["revoke"])]);
  }
});

test("native session binding rejects ambiguous stored identity before any owner or storage effect", async () => {
  const { createNativeIdentitySession } = await import("./index.ts");
  const owner = "http://127.0.0.1:3211";
  const actorId = "fixture-actor";
  for (const role of ["customer", "merchant"]) {
    const key = role === "customer" ? "bthwani.customer.synthetic-identity.v1" : "bthwani.merchant.synthetic-admission.v1";
    const bindingKey = key + ".binding.v1";
    const refreshKey = key + ".refresh.v1";
    const pendingKey = key + ".pending.v1";
    const valid = JSON.stringify({ origin: owner, actorId });
    const invalid = [
      '{"origin":"http://other.invalid","origin":' + JSON.stringify(owner) + ',"actorId":"fixture-actor"}',
      valid.slice(0, -1) + ',"actorId":"fixture-other"}',
      valid.slice(0, -1) + ',"\\u0061ctorId":"fixture-other"}',
      valid.slice(0, -1) + ',"actorId":"fixture-actor"}',
      valid.slice(0, -1) + ',"extra":true}',
      valid + " {}",
      JSON.stringify({ origin: owner, actorId: "\ud800" }),
      JSON.stringify({ origin: "http://localhost:3211", actorId }),
      JSON.stringify({ origin: owner, actorId: 123 }),
      "null", "[]", "{}", JSON.stringify(actorId),
    ];
    const actions = [
      ["read", (session, signal) => session.read(signal)],
      ["executeOwner", (session, signal) => session.executeOwner(signal, () => assert.fail("invalid binding dispatched"), actorId)],
      ["requestCode", (session, signal) => session.requestCode("770000001", signal)],
      ["verify", (session, signal) => session.verify("fixture-ticket", "123456", signal)],
      ["signOut", (session, signal) => session.signOut(signal, actorId)],
    ];
    for (const raw of invalid) {
      for (const installed of [false, true]) {
        for (const [name, action] of actions) {
          const values = new Map([[bindingKey, raw]]);
          if (installed) {
            values.set(key, bearer);
            values.set(refreshKey, rotatedBearer);
            values.set(pendingKey, "refreshing");
          }
          const before = new Map(values);
          const effects = [];
          const store = {
            get: async k => values.get(k) ?? null,
            put: async (k, v) => { effects.push("put"); values.set(k, v); },
            remove: async k => { effects.push("remove"); values.delete(k); },
          };
          await withFetch(async () => {
            effects.push("fetch");
            throw new Error("unexpected owner call");
          }, async () => {
            const session = createNativeIdentitySession(store, owner, role);
            const expected = role === "customer" ? "OWNER_UNAVAILABLE" : "SESSION_BINDING_UNVERIFIED";
            await assert.rejects(action(session, new AbortController().signal), { code: expected });
          });
          assert.deepEqual(effects, [], role + "/" + name + "/" + installed + "/" + raw);
          assert.deepEqual(values, before);
        }
      }
    }
    // The existing valid representation remains readable, including escaped names.
    for (const raw of [valid, valid.replace("actorId", "\\u0061ctorId")]) {
      const effects = [];
      const values = new Map([[bindingKey, raw]]);
      const store = {
        get: async k => values.get(k) ?? null,
        put: async (k, v) => { values.set(k, v); },
        remove: async k => { values.delete(k); },
      };
      await withFetch(async () => {
        effects.push("fetch");
        throw new Error("unexpected owner call");
      }, async () => {
        assert.deepEqual(await createNativeIdentitySession(store, owner, role).read(new AbortController().signal),
          { enabled: true, session: null });
      });
      assert.equal(values.size, 0);
      assert.deepEqual(effects, []);
    }
  }
});

test("late renewal denial cannot quarantine or retire a replacement native session", async () => {
  const { createNativeIdentitySession } = await import("./index.ts");
  for (const role of ["customer", "merchant"]) {
    const owner = "http://127.0.0.1:3211";
    const key = role === "customer" ? "bthwani.customer.synthetic-identity.v1" : "bthwani.merchant.synthetic-admission.v1";
    const refreshKey = key + ".refresh.v1", bindingKey = key + ".binding.v1", pendingKey = key + ".pending.v1";
    const oldRefresh = Buffer.alloc(32, 41).toString("base64url");
    const newRefresh = Buffer.alloc(32, 42).toString("base64url");
    const values = new Map([[key, bearer], [refreshKey, oldRefresh],
      [bindingKey, JSON.stringify({origin: owner, actorId: "fixture-original", familyId})]]);
    const replacement = new Map([[key, rotatedBearer], [refreshKey, newRefresh],
      [bindingKey, JSON.stringify({origin: owner, actorId: "fixture-replacement", familyId})]]);
    const store = { get: async k => values.get(k) ?? null, put: async (k, v) => { values.set(k, v); },
      remove: async k => { values.delete(k); } };
    const calls = [];
    await withFetch(async (_url, options) => {
      calls.push(options.method);
      if (options.method === "GET") {
        if (options.headers.Authorization === "Bearer " + bearer) {
          return response({error: "UNAUTHORIZED"}, 401);
        }
        return response({actorId: "fixture-replacement", role, familyId, sessionExpiresAt: expires()});
      }
      if (options.method === "POST") {
        values.clear();
        for (const [k, v] of replacement) values.set(k, v);
        return response({error: "UNAUTHORIZED"}, 401);
      }
      return new Response(null, {status: 204, headers: {"Cache-Control": "no-store"}});
    }, async () => {
      await rejectsAs(() => createNativeIdentitySession(store, owner, role).read(new AbortController().signal),
        0, "OWNER_RESPONSE_STALE");
    });
    assert.deepEqual(values, replacement, role);
    assert.equal(values.has(pendingKey), false, role);
    assert.deepEqual(calls, ["GET", "POST"], role);
  }
});

test("persistent renewal requires a verified actor expectation before any credential mutation", async () => {
  for (const role of ["customer", "merchant", "captain", "operator"]) {
    const methods = [];
    let prepared = 0;
    let handedOff = 0;
    await withFetch(async (_url, options) => {
      methods.push(options.method);
      return response({ error: "UNAUTHORIZED" }, 401);
    }, () => rejectsAs(() => readPersistentIdentityRole(origin, bearer, rotatedBearer, role,
      new AbortController().signal, async () => { prepared++; },
      async () => { handedOff++; return false; }), 401, "UNAUTHORIZED"));
    assert.deepEqual(methods, ["GET"], role);
    assert.equal(prepared, 0, role);
    assert.equal(handedOff, 0, role);
  }
});

test("a rejected storage handoff remains rejected during cleanup outage; failed quarantine never rotates", async () => {
  const refresh = Buffer.alloc(32, 35).toString("base64url");
  const next = Buffer.alloc(32, 39).toString("base64url");
  const signal = new AbortController().signal;
  let calls = 0;
  let reads = 0;
  await withFetch(async (_url, options) => {
    calls++;
    if (options.method === "GET") return response(++reads === 1 ? principal() : persistentPrincipal());
    if (options.method === "DELETE") throw new Error("cleanup unavailable");
    return response({ familyId, refreshToken: next, refreshExpiresAt: expires() }, 201);
  }, () => rejectsAs(() => readPersistentIdentityRole(origin, bearer, null, "customer", signal,
    async () => assert.fail("unexpected rotation"), async () => false), 0, "OWNER_RESPONSE_STALE"));
  assert.equal(calls, 4);
  await withFetch(async (_url, options) => {
    assert.equal(options.method, "GET");
    return response({ error: "UNAUTHORIZED" }, 401);
  }, () => rejectsAs(() => readPersistentIdentityRole(origin, bearer, refresh, "customer", signal,
    async () => { throw new IdentityClientError(0, "OWNER_RESPONSE_STALE"); },
    async () => assert.fail("unexpected handoff"), principal().actorId, familyId), 0, "OWNER_RESPONSE_STALE"));
});

test("an unresponsive rotation times out once without retry or credential handoff", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const refresh = Buffer.alloc(32, 35).toString("base64url");
  const started = Promise.withResolvers();
  let rotations = 0;
  await withFetch(async (_url, options) => {
    if (options.method === "GET") return response({ error: "UNAUTHORIZED" }, 401);
    rotations++;
    started.resolve();
    return new Promise(() => {});
  }, async () => {
    const result = rejectsAs(() => readPersistentIdentityRole(origin, bearer, refresh, "customer",
      new AbortController().signal, async () => {}, async () => assert.fail("unexpected handoff"), principal().actorId, familyId),
    0, "OPERATION_RESULT_UNKNOWN");
    await started.promise;
    t.mock.timers.tick(10_000);
    await result;
  });
  assert.equal(rotations, 1);
});

test("unverified rotation never releases quarantine even if revocation fails", async () => {
  const previous = Buffer.alloc(32, 35).toString("base64url");
  const next = Buffer.alloc(32, 39).toString("base64url");
  const current = { ...persistentPrincipal(), sessionExpiresAt: new Date(Date.now() + 30_000).toISOString() };
  for (const outcome of ["actor", "role", "outage"]) {
    let quarantine = false;
    let published = null;
    let revocations = 0;
    await withFetch(async (_url, options) => {
      if (options.method === "DELETE") { revocations++; throw new Error("revocation unavailable"); }
      if (options.method === "POST") return response({ ...admission(), familyId, refreshToken: next, refreshExpiresAt: expires() });
      if (options.headers.Authorization === "Bearer " + bearer) return response(current);
      if (outcome === "outage") throw new Error("readback unavailable");
      return response({ ...persistentPrincipal(), ...(outcome === "actor" ? { actorId: "another-actor" } : { role: "merchant" }) });
    }, async () => {
      await assert.rejects(() => readPersistentIdentityRole(origin, bearer, previous, "customer",
        new AbortController().signal, async () => { quarantine = true; },
        async credentials => { published = credentials; quarantine = false; return true; }, current.actorId, familyId));
      assert.equal(published, null, outcome);
      assert.equal(quarantine, true, outcome);
      assert.equal(revocations, 1, outcome);
    });
  }
});

test("Identity aborts oversized success and denial streams before buffering the response", async () => {
  for (const status of [200, 401, 201]) {
    let pulls = 0, cancelled = false;
    const initial = new TextEncoder().encode(JSON.stringify(status === 200 ? principal() :
      status === 201 ? admission() : { error: "UNAUTHORIZED" }));
    const stream = new ReadableStream({
      pull(controller) {
        pulls++;
        if (pulls === 1) controller.enqueue(initial);
        else if (pulls <= 12) controller.enqueue(new Uint8Array(4096).fill(32));
        else controller.close();
      },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    const res = new Response(stream, {status, headers: {
      "Content-Type": "application/json", "Cache-Control": "no-store",
      ...(status === 401 ? {"WWW-Authenticate": 'Bearer realm="identity"'} : {}),
    }});
    await withFetch(async () => res, () => status === 201 ?
      rejectsAs(() => admitCurrentCustomerAsMerchant(origin, bearer), 502, "OPERATION_RESULT_UNKNOWN") :
      rejectsAs(() => readVerifiedIdentitySession(origin, bearer), 502, "OWNER_RESPONSE_INVALID"));
    assert.ok(cancelled, "oversized stream must be cancelled, status " + status);
    assert.ok(pulls < 12, "must not read remaining oversized response");
    assert.equal(res.body.locked, false);
  }
});

test("Identity measures UTF-8 bytes and rejects malformed encoding", async () => {
  // Non-ASCII padding inside a JSON string in a denial would otherwise be
  // parsed as an allowlisted rejection despite crossing the owner byte cap.
  const denial = { error: "UNAUTHORIZED", detail: "ع".repeat(9000) };
  await withFetch(async () => response(denial, 401),
    () => rejectsAs(() => readVerifiedIdentitySession(origin, bearer), 502, "OWNER_RESPONSE_INVALID"));
  const malformed = new Uint8Array([...new TextEncoder().encode('{"actorId":"a'), 0xff,
    ...new TextEncoder().encode('","role":"customer","sessionExpiresAt":"' + expires() + '"}')]);
  await withFetch(async () => new Response(malformed, { headers: {
    "Content-Type": "application/json", "Cache-Control": "no-store",
  } }), () => rejectsAs(() => readVerifiedIdentitySession(origin, bearer), 502, "OWNER_RESPONSE_INVALID"));
});

test("Identity stops stalled bodies on an absolute deadline and releases the reader", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const status of [200, 401, 201]) {
    const started = Promise.withResolvers();
    let cancelled = false;
    const res = new Response(new ReadableStream({
      pull() { started.resolve(); return new Promise(() => {}); },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 }), { status, headers: {
      "Content-Type": "application/json", "Cache-Control": "no-store",
      ...(status === 401 ? {"WWW-Authenticate": 'Bearer realm="identity"'} : {}),
    } });
    await withFetch(async () => res, async () => {
      const pending = status === 201 ?
        rejectsAs(() => admitCurrentCustomerAsMerchant(origin, bearer), 502, "OPERATION_RESULT_UNKNOWN") :
        rejectsAs(() => readVerifiedIdentitySession(origin, bearer), 0, "OWNER_NETWORK_UNAVAILABLE");
      await started.promise;
      t.mock.timers.tick(5_000);
      await pending;
    });
    assert.equal(cancelled, true);
    assert.equal(res.body.locked, false);
  }
});

test("Identity rejects absent streams, unsafe paths and declared oversize without a fallback read", async () => {
  const { ownerRequest } = await import("./transport.ts");
  await withFetch(async () => assert.fail("unsafe request dispatched"), async () => {
    for (const path of ["https://elsewhere.test/session", "//elsewhere.test/session", "/\\elsewhere.test/session"]) {
      await rejectsAs(() => ownerRequest(origin, path, bearer, "GET", 200), 0, "IDENTITY_ENDPOINT_UNSAFE");
    }
  });
  const headers = new Headers({ "Content-Type": "application/json", "Cache-Control": "no-store" });
  await withFetch(async () => ({ status: 200, ok: true, headers, body: null,
    text: () => assert.fail("unbounded text fallback"), json: () => assert.fail("unbounded JSON fallback"),
  }), () => rejectsAs(() => readVerifiedIdentitySession(origin, bearer), 502, "OWNER_RESPONSE_INVALID"));
  for (const status of [200, 202]) {
    let cancelled = false;
    const res = new Response(new ReadableStream({
      pull() { assert.fail("rejected body must not be consumed"); },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 }), { status, headers: {
      "Content-Type": "application/json", "Cache-Control": "no-store", "Content-Length": "16385",
    } });
    await withFetch(async () => res,
      () => rejectsAs(() => readVerifiedIdentitySession(origin, bearer), 502, "OWNER_RESPONSE_INVALID"));
    assert.equal(cancelled, true);
  }
});

test("Identity accepts valid split UTF-8 at the exact byte limit", async () => {
  const expected = { ...principal(), actorId: "ع" };
  const encoder = new TextEncoder();
  const bytes = encoder.encode(JSON.stringify(expected));
  const padded = new Uint8Array(16384).fill(32);
  padded.set(bytes);
  const split = bytes.indexOf(0xd8) + 1;
  assert.ok(split > 0);
  const res = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(padded.subarray(0, split));
      controller.enqueue(padded.subarray(split));
      controller.close();
    },
  }), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
  await withFetch(async () => res, async () => {
    assert.deepEqual(await readVerifiedIdentitySession(origin, bearer), expected);
  });
  assert.equal(res.body.locked, false);
});

test("Identity cleanup rejection cannot replace the authoritative failure", async () => {
  for (const headers of [
    { "Content-Type": "text/html", "Cache-Control": "no-store" },
    { "Content-Type": "application/json", "Cache-Control": "no-store" },
  ]) {
    let cancelled = false;
    const res = new Response(new ReadableStream({
      pull(controller) { controller.enqueue(new Uint8Array(16385)); },
      cancel() { cancelled = true; return Promise.reject(new Error("cleanup failed")); },
    }, { highWaterMark: 0 }), { headers });
    await withFetch(async () => res,
      () => rejectsAs(() => readVerifiedIdentitySession(origin, bearer), 502, "OWNER_RESPONSE_INVALID"));
    assert.equal(cancelled, true);
    assert.equal(res.body.locked, false);
  }
});

test("Identity discard protects against a synchronous native bridge failure", async () => {
  const headers = new Headers({ "Content-Type": "application/json", "Cache-Control": "no-store" });
  await withFetch(async () => ({
    status: 202, ok: true, headers,
    get body() { throw new Error("native body accessor failed"); },
  }), () => rejectsAs(() => readVerifiedIdentitySession(origin, bearer), 502, "OWNER_RESPONSE_INVALID"));
  let released = false;
  await withFetch(async () => ({
    status: 200, ok: true, headers,
    body: { getReader() { return {
      read: async () => ({ done: false, value: new Uint8Array(16385) }),
      cancel() { throw new Error("native cancel failed"); },
      releaseLock() { released = true; },
    }; } },
  }), () => rejectsAs(() => readVerifiedIdentitySession(origin, bearer), 502, "OWNER_RESPONSE_INVALID"));
  assert.equal(released, true);
});

test("Identity reader ownership preserves complete receipts and releases failed acquisition", async () => {
  const current = principal();
  const issued = admission();
  const cases = [
    { status: 200, body: JSON.stringify(current), run: () => readVerifiedIdentitySession(origin, bearer), expected: current },
    { status: 201, body: JSON.stringify(issued), run: () => admitCurrentCustomerAsMerchant(origin, bearer), expected: issued },
    { status: 204, body: "", run: () => revokeVerifiedIdentitySession(origin, bearer), expected: undefined },
    { status: 401, body: '{"error":"UNAUTHORIZED"}', run: () => readVerifiedIdentitySession(origin, bearer), denial: true },
    { status: 200, body: "{", run: () => readVerifiedIdentitySession(origin, bearer), invalid: true },
  ];
  for (const entry of cases) {
    let releases = 0;
    let cancellations = 0;
    let reads = 0;
    const bytes = new TextEncoder().encode(entry.body);
    const headers = new Headers({ "Content-Type": "application/json", "Cache-Control": "no-store",
      "WWW-Authenticate": 'Bearer realm="identity"' });
    await withFetch(async () => ({
      status: entry.status, ok: entry.status < 300, headers,
      body: { getReader() { return {
        read: async () => reads++ === 0 && bytes.length > 0
          ? { done: false, value: bytes } : { done: true },
        cancel() { cancellations++; return Promise.resolve(); },
        releaseLock() { releases++; throw new Error("native release failed"); },
      }; } },
    }), async () => {
      if (entry.denial) await rejectsAs(entry.run, 401, "UNAUTHORIZED");
      else if (entry.invalid) await rejectsAs(entry.run, 502, "OWNER_RESPONSE_INVALID");
      else assert.deepEqual(await entry.run(), entry.expected);
    });
    assert.equal(releases, 1);
    assert.equal(cancellations, 0, "complete byte stream is not cancelled");
  }
  let cancelled = 0;
  await withFetch(async () => ({
    status: 200, ok: true,
    headers: new Headers({ "Content-Type": "application/json", "Cache-Control": "no-store" }),
    body: {
      locked: false,
      getReader() { throw new Error("native acquisition failed"); },
      cancel() { cancelled++; return Promise.resolve(); },
    },
  }), () => rejectsAs(() => readVerifiedIdentitySession(origin, bearer), 502, "OWNER_RESPONSE_INVALID"));
  assert.equal(cancelled, 1, "failed acquisition must discard the unowned body");
});

test("optional persistent enrollment has a finite header deadline and does not publish a late grant", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const current = principal();
  const started = Promise.withResolvers();
  const late = Promise.withResolvers();
  const signal = new AbortController().signal;
  let calls = 0;
  let ownerSignal;
  await withFetch(async (url, options) => {
    calls++;
    if (new URL(url).pathname === "/v1/sessions/current") return response(current);
    ownerSignal = options.signal;
    started.resolve();
    return late.promise;
  }, async () => {
    let outcome;
    const pending = readPersistentIdentityRole(origin, bearer, null, "customer", signal,
      async () => assert.fail("unexpected rotation"), async () => assert.fail("late grant persisted"))
      .then(value => { outcome = { value }; }, error => { outcome = { error }; });
    await started.promise;
    try {
      t.mock.timers.tick(5000);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(ownerSignal.aborted, true);
      assert.equal(signal.aborted, false);
      assert.deepEqual(outcome, { value: { session: current, bearer } });
    } finally {
      late.resolve(response({ refreshToken: rotatedBearer, refreshExpiresAt: expires() }, 201));
      await pending;
    }
  });
  assert.equal(calls, 2);
});

test("rotated refresh receipt that expires during owner verification never reaches durable handoff", async () => {
  const now = Date.now();
  const oldRefresh = Buffer.alloc(32, 35).toString("base64url");
  const newRefresh = Buffer.alloc(32, 39).toString("base64url");
  const current = { ...persistentPrincipal(), sessionExpiresAt: new Date(now + 30_000).toISOString() };
  const receipt = { ...admission(), familyId, refreshToken: newRefresh, refreshExpiresAt: new Date(now + 1000).toISOString() };
  const realNow = Date.now;
  let handoffs = 0;
  let cleanup = 0;
  try {
    Date.now = () => now;
    await withFetch(async (_url, options) => {
      if (options.method === "DELETE") {
        assert.equal(options.headers.Authorization, "Bearer " + newRefresh);
        cleanup++;
        return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
      }
      if (options.method === "POST") return response(receipt);
      if (options.headers.Authorization === "Bearer " + bearer) return response(current);
      Date.now = () => now + 1001;
      return response(persistentPrincipal());
    }, () => rejectsAs(() => readPersistentIdentityRole(origin, bearer, oldRefresh, "customer",
      new AbortController().signal, async () => {}, async () => { handoffs++; return true; }, principal().actorId, familyId),
      502, "OPERATION_RESULT_UNKNOWN"));
  } finally { Date.now = realNow; }
  assert.equal(handoffs, 0);
  assert.equal(cleanup, 1);
});

test("persistent current read deadline fails as an outage without consuming a refresh credential", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const started = Promise.withResolvers();
  const late = Promise.withResolvers();
  const caller = new AbortController();
  let requests = 0;
  let ownerSignal;
  await withFetch(async (_url, options) => {
    requests++;
    assert.equal(options.method, "GET");
    ownerSignal = options.signal;
    started.resolve();
    return late.promise;
  }, async () => {
    let outcome;
    const pending = readPersistentIdentityRole(origin, bearer, rotatedBearer, "customer", caller.signal,
      async () => assert.fail("outage must not rotate"), async () => assert.fail("outage must not persist"))
      .then(value => { outcome = value; }, error => { outcome = error; });
    await started.promise;
    try {
      t.mock.timers.tick(5000);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(ownerSignal.aborted, true);
      assert.equal(caller.signal.aborted, false);
      assert.ok(outcome instanceof IdentityClientError);
      assert.equal(outcome.status, 0);
      assert.equal(outcome.code, "OWNER_NETWORK_UNAVAILABLE");
    } finally { late.resolve(response(principal())); await pending; }
  });
  assert.equal(requests, 1);
});

test("persistent handoff rejects expiry of the issued access receipt and the verified principal", async () => {
  const now = Date.now();
  const next = Buffer.alloc(32, 39).toString("base64url");
  const previous = Buffer.alloc(32, 35).toString("base64url");
  for (const expired of ["issued access", "verified principal"]) {
    const actualNow = Date.now;
    let cleanup = 0;
    let handoffs = 0;
    try {
      Date.now = () => now;
      const current = { ...persistentPrincipal(), sessionExpiresAt: new Date(now + 30_000).toISOString() };
      const issued = { ...admission(), familyId, refreshToken: next, refreshExpiresAt: expires(),
        sessionExpiresAt: new Date(now + (expired === "issued access" ? 1000 : 60_000)).toISOString() };
      await withFetch(async (_url, options) => {
        if (options.method === "DELETE") {
          cleanup++;
          return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
        }
        if (options.method === "POST") return response(issued);
        if (options.headers.Authorization === "Bearer " + bearer) return response(current);
        if (expired === "issued access") {
          Date.now = () => now + 1001;
          return response(persistentPrincipal());
        }
        // Keep the expiry valid through the transport parser, then expire
        // immediately before the durable handoff admission recheck.
        let reads = 0;
        Date.now = () => ++reads === 1 ? now : now + 1001;
        return response({ ...persistentPrincipal(), sessionExpiresAt: new Date(now + 1000).toISOString() });
      }, async () => {
        await assert.rejects(() => readPersistentIdentityRole(origin, bearer, previous, "customer",
          new AbortController().signal, async () => {}, async () => { handoffs++; return true; }, current.actorId, familyId),
        error => error instanceof IdentityClientError);
      });
    } finally { Date.now = actualNow; }
    assert.equal(handoffs, 0, expired);
    assert.equal(cleanup, 1, expired);
  }
});

test("pre-cancelled persistent operations never dispatch or consume credentials", async () => {
  const caller = new AbortController();
  caller.abort();
  await withFetch(async () => assert.fail("cancelled persistent operation dispatched"), async () => {
    await rejectsAs(() => establishPersistentIdentitySession(origin, bearer, caller.signal), 0, "OPERATION_RESULT_UNKNOWN");
    await rejectsAs(() => rotatePersistentIdentitySession(origin, rotatedBearer, familyContext(), caller.signal), 0, "OPERATION_RESULT_UNKNOWN");
    await rejectsAs(() => revokePersistentIdentitySession(origin, rotatedBearer, familyContext(), caller.signal), 0, "OPERATION_RESULT_UNKNOWN");
    await rejectsAs(() => readPersistentIdentityRole(origin, bearer, rotatedBearer, "customer", caller.signal,
      async () => assert.fail("cancelled rotation"), async () => assert.fail("cancelled handoff")), 0, "OWNER_RESPONSE_STALE");
  });
});

test("ordinary Identity operations have bounded headers, stable uncertainty and no late body admission", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const cases = [
    [() => readVerifiedIdentitySession(origin, bearer), 5000, "OWNER_NETWORK_UNAVAILABLE"],
    [() => issueCustomerPhoneChallenge(origin, "+967770000001"), 10000, "OPERATION_RESULT_UNKNOWN"],
    [() => verifyCustomerPhoneChallenge(origin, "a".repeat(48), "123456"), 10000, "OPERATION_RESULT_UNKNOWN"],
    [() => admitCurrentCustomerAsMerchant(origin, bearer), 10000, "OPERATION_RESULT_UNKNOWN"],
    [() => reviewOriginalOperatorPermissions(origin, bearer, "operator-target"), 10000, "OWNER_NETWORK_UNAVAILABLE"],
    [() => changeOriginalOperatorPermission(origin, bearer, "operator-target", "operations",
      { state: "ACTIVE", expectedVersion: 0, operationId: "command-123", reason: "synthetic audit" }), 10000, "OPERATION_RESULT_UNKNOWN"],
    [() => revokeVerifiedIdentitySession(origin, bearer), 10000, "OPERATION_RESULT_UNKNOWN"],
  ];
  for (const [call, ms, code] of cases) {
    const started = Promise.withResolvers(), late = Promise.withResolvers();
    let ownerSignal, outcome, cancelled = false;
    let requests = 0;
    const reply = new Response(new ReadableStream({
      pull() { assert.fail("late reply must not be read"); },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 }), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
    await withFetch(async (_url, options) => {
      requests++;
      ownerSignal = options.signal;
      started.resolve();
      return late.promise;
    }, async () => {
      const pending = call().then(value => { outcome = value; }, error => { outcome = error; });
      await Promise.race([started.promise, pending]);
      try {
        assert.equal(requests, 1);
        t.mock.timers.tick(ms);
        await new Promise(resolve => setImmediate(resolve));
        assert.ok(outcome instanceof IdentityClientError, "headers must settle within the deadline");
        assert.equal(outcome.status, 0);
        assert.equal(outcome.code, code);
        assert.equal(ownerSignal.aborted, true);
      } finally {
        late.resolve(reply);
        await pending;
      }
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(cancelled, true);
      assert.equal(reply.body.locked, false);
      assert.equal(requests, 1);
    });
  }
});

test("current-session header and body consume one absolute request budget", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const headers = Promise.withResolvers(), bodyStarted = Promise.withResolvers(), requestStarted = Promise.withResolvers();
  let cancelled = false, ownerSignal, outcome;
  const reply = new Response(new ReadableStream({
    pull() { bodyStarted.resolve(); return new Promise(() => {}); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 }), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
  const caller = new AbortController();
  await withFetch(async (_url, options) => { ownerSignal = options.signal; requestStarted.resolve(); return headers.promise; }, async () => {
    const pending = readVerifiedIdentitySession(origin, bearer, caller.signal).then(value => { outcome = value; }, error => { outcome = error; });
    await requestStarted.promise;
    t.mock.timers.tick(4000);
    headers.resolve(reply);
    await bodyStarted.promise;
    try {
      t.mock.timers.tick(1000);
      await new Promise(resolve => setImmediate(resolve));
      assert.ok(outcome instanceof IdentityClientError, "body cannot restart the request budget");
      assert.equal(outcome.code, "OWNER_NETWORK_UNAVAILABLE");
      assert.equal(ownerSignal.aborted, true);
      assert.equal(caller.signal.aborted, false);
    } finally { caller.abort(); await pending; }
  });
  assert.equal(cancelled, true);
  assert.equal(reply.body.locked, false);
});

test("both Identity revocation paths reject contradictory empty owner receipts", async () => {
  const operations = [
    () => revokeVerifiedIdentitySession(origin, bearer),
    () => revokePersistentIdentitySession(origin, rotatedBearer, familyContext()),
  ];
  for (const operation of operations) {
    for (const headers of [
      { "Cache-Control": "no-store", "Content-Length": "1" },
      { "Cache-Control": "no-store", "Transfer-Encoding": "chunked" },
      { "Cache-Control": "no-store", "Content-Length": "0, 1" },
    ]) {
      await withFetch(async () => new Response(null, { status: 204, headers }),
        () => rejectsAs(operation, 502, "OPERATION_RESULT_UNKNOWN"));
    }
    let cancelled = 0;
    const body = new ReadableStream({
      pull(controller) { controller.enqueue(new Uint8Array([1])); },
      cancel() { cancelled++; },
    }, { highWaterMark: 0 });
    await withFetch(async () => ({
      status: 204, ok: true, headers: new Headers({ "Cache-Control": "no-store" }), body,
    }), () => rejectsAs(operation, 502, "OPERATION_RESULT_UNKNOWN"));
    assert.equal(cancelled, 1);
    assert.equal(body.locked, false);
    await withFetch(async () => new Response(null, {
      status: 204, headers: { "Cache-Control": "no-store", "Content-Length": "0" },
    }), operation);
    const empty = new ReadableStream({ start(controller) {
      controller.enqueue(new Uint8Array(0));
      controller.close();
    } });
    await withFetch(async () => ({
      status: 204, ok: true, headers: new Headers({ "Cache-Control": "no-store" }), body: empty,
    }), operation);
    assert.equal(empty.locked, false);
  }
});

test("Identity empty stream cannot extend the owner request deadline", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let cancelled = false;
  const started = Promise.withResolvers();
  const body = new ReadableStream({
    pull() { started.resolve(); return new Promise(() => {}); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  await withFetch(async () => ({
    status: 204, ok: true, headers: new Headers({ "Cache-Control": "no-store" }), body,
  }), async () => {
    const pending = rejectsAs(() => revokeVerifiedIdentitySession(origin, bearer), 502, "OPERATION_RESULT_UNKNOWN");
    await started.promise;
    t.mock.timers.tick(5000);
    await pending;
  });
  assert.equal(cancelled, true);
  assert.equal(body.locked, false);
});

test("Identity revocation admits only empty private receipts over real HTTP", { timeout: 15000 }, async () => {
  const { createServer } = await import("node:http");
  const { once } = await import("node:events");
  const trace = [];
  let mode = "valid";
  const server = createServer((request, reply) => {
    trace.push([request.method, request.url, request.headers.authorization]);
    reply.setHeader("Cache-Control", "no-store");
    if (request.method === "GET") {
      reply.setHeader("Content-Type", "application/json");
      reply.end(JSON.stringify(principal()));
      return;
    }
    if (mode === "length") reply.setHeader("Content-Length", "1");
    if (mode === "transfer") reply.setHeader("Transfer-Encoding", "chunked");
    reply.statusCode = 204;
    reply.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = "http://127.0.0.1:" + server.address().port;
    for (const revoke of [revokeVerifiedIdentitySession, revokePersistentIdentitySession]) {
      mode = "valid";
      const run = () => revoke === revokePersistentIdentitySession ? revoke(address, bearer, familyContext()) : revoke(address, bearer);
      await run();
      for (mode of ["length", "transfer"]) {
        await assert.rejects(run,
          error => error instanceof IdentityClientError && error.code === "OPERATION_RESULT_UNKNOWN");
      }
    }
    assert.equal((await readVerifiedIdentitySession(address, bearer)).actorId, "actor-123");
    assert.deepEqual(trace, [
      ...Array.from({ length: 3 }, () => ["DELETE", "/v1/sessions/current", "Bearer " + bearer]),
      ...Array.from({ length: 3 }, () => ["DELETE", "/v1/sessions/refresh", "Bearer " + bearer]),
      ["GET", "/v1/sessions/current", "Bearer " + bearer],
    ]);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test("Identity expiry admission rejects normalized impossible owner timestamps across all receipt types", async () => {
  const invalid = [
    "2099-02-30T12:00:00Z",
    "2100-02-29T12:00:00+03:00",
    "2099-04-31T12:00:00-03:00",
    "2099-02-28T24:00:00Z",
    "2099-02-28T12:60:00Z",
    "2099-02-28T12:00:60Z",
    "2099-02-28T12:00:00+24:00",
    "2099-02-28T12:00:00+03:60",
    "2099-02-28T12:00:00.1234567890Z",
    "2099-02-28T12:00:00,1234567891Z",
    "2099-02-28T12:00:00,1Z",
    "2099-02-28T0:00:00Z",
    "2099-02-28T12:00:00.1234567891Z",
    "2099-02-28T12:00:00Z\n",
  ];
  const valid = [
    "2096-02-29T12:00:00Z",
    "2100-02-28T12:00:00.123456789+03:00",
    "2099-04-30T23:59:59.1-03:30",
  ];
  const routes = [
    [readVerifiedIdentitySession, stamp => ({ ...principal(), sessionExpiresAt: stamp }), 200, "OWNER_RESPONSE_INVALID"],
    [admitCurrentCustomerAsMerchant, stamp => ({ ...admission(), sessionExpiresAt: stamp }), 201, "OPERATION_RESULT_UNKNOWN"],
    [establishPersistentIdentitySession, stamp => ({ familyId, refreshToken: rotatedBearer, refreshExpiresAt: stamp }), 201, "OPERATION_RESULT_UNKNOWN"],
    [rotatePersistentIdentitySession, stamp => ({ ...admission(), familyId, refreshToken: bearer, refreshExpiresAt: stamp }), 200, "OPERATION_RESULT_UNKNOWN"],
    [rotatePersistentIdentitySession, stamp => ({ familyId, accessToken: rotatedBearer, sessionExpiresAt: stamp, refreshToken: bearer, refreshExpiresAt: expires() }), 200, "OPERATION_RESULT_UNKNOWN"],
  ];
  for (const [invoke, receipt, status, code] of routes) {
    for (const stamp of valid) {
      const expected = receipt(stamp);
      await withFetch(async () => response(expected, status), async () =>
        assert.deepEqual(await invoke(origin, bearer, invoke === rotatePersistentIdentitySession ? familyContext() : undefined), expected));
    }
    for (const stamp of invalid) {
      let requests = 0;
      await withFetch(async () => {
        requests++;
        return response(receipt(stamp), status);
      }, () => rejectsAs(() => invoke(origin, bearer, invoke === rotatePersistentIdentitySession ? familyContext() : undefined), 502, code));
      assert.equal(requests, 1);
    }
  }
});

test("actual Identity permission HTTP preserves exact mathematical integer receipts before numeric rounding", async t => {
  const { createServer } = await import("node:http");
  const target = "operator-123";
  const command = { state: "ACTIVE", expectedVersion: 1, operationId: "permission-op-wire", reason: "Synthetic exact integer test" };
  let token = "2";
  let state = "ACTIVE";
  let calls = 0;
  const server = createServer(async (req, res) => {
    for await (const _ of req) { /* synthetic body */ }
    calls++;
    const row = '{"permission":"finance","state":"' + state + '","version":' + token + '}';
    const body = req.method === "GET"
      ? '{"targetActorId":"' + target + '","permissions":[' + row + ']}'
      : '{"targetActorId":"' + target + '",' + row.slice(1);
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(body);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  const base = "http://127.0.0.1:" + server.address().port;
  const read = () => reviewOriginalOperatorPermissions(base, bearer, target);
  const write = () => changeOriginalOperatorPermission(base, bearer, target, "finance", command);
  for (const raw of ["2", "2.0", "20e-1", "0.02E+2"]) {
    token = raw;
    assert.equal((await read())[0].version, 2, raw);
    assert.equal((await write()).version, 2, raw);
  }
  token = "9007199254740991";
  await rejectsAs(read, 502, "OWNER_RESPONSE_INVALID");
  state = "REVOKED";
  assert.equal((await read())[0].version, Number.MAX_SAFE_INTEGER);
  state = "ACTIVE";
  const outcomes = [];
  for (const raw of ["2.00000000000000001", "1.99999999999999999", "200000000000000001e-17", "9007199254740990.9", "9007199254740992", "1e400", "2.5", "0", "-1", "1e-400"]) {
    token = raw;
    for (const [run, code] of [[read, "OWNER_RESPONSE_INVALID"], [write, "OPERATION_RESULT_UNKNOWN"]]) {
      try {
        await run();
        outcomes.push({ raw, code, accepted: true });
      } catch (error) {
        if (!(error instanceof IdentityClientError && error.status === 502 && error.code === code)) {
          outcomes.push({ raw, code, unexpected: String(error) });
        }
      }
    }
  }
  assert.equal(calls, 30, "all cases must reach the actual isolated HTTP owner once");
  assert.deepEqual(outcomes, [], "rounded wire values cannot become confirmed revisions");
});

test("Identity admits only actionable, exact operation-scoped rejection and unambiguous JSON over HTTP", { timeout: 15000 }, async () => {
  const { createServer } = await import("node:http");
  let reply;
  let calls = 0;
  const trace = [];
  const server = createServer((req, res) => {
    calls++;
    trace.push([req.method, req.url]);
    req.resume();
    res.writeHead(reply.status, reply.headers ?? {"Content-Type":"application/json","Cache-Control":"no-store",...(reply.status === 401 ? {"WWW-Authenticate": 'Bearer realm="identity"'} : {})});
    if (reply.disconnected) {
      res.once("close", reply.disconnected.resolve);
      res.write('{"error":');
    } else {
      res.end(reply.body);
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0,"127.0.0.1",resolve);
  });
  const base = "http://127.0.0.1:" + server.address().port;
  const read = () => readVerifiedIdentitySession(base,bearer);
  const write = () => admitCurrentCustomerAsMerchant(base,bearer);
  try {
    for (const [status,body,headers] of [
      [401,'{"error":"UNAUTHORIZED"}',{"Content-Type":"application/json","Cache-Control":"no-store"}],
      [401,'{"error":"UNAUTHORIZED"}',{"Content-Type":"application/json","Cache-Control":"no-store","WWW-Authenticate":'Bearer realm="wlt"'}],
      [401,'{"error":"UNAUTHORIZED"}',{"Content-Type":"application/json","Cache-Control":"no-store","WWW-Authenticate":'Basic realm="identity"'}],
      [401,'{"error":"UNAUTHORIZED"}',{"Content-Type":"application/json","Cache-Control":"no-store","WWW-Authenticate":['Bearer realm="identity"','Bearer realm="identity"']}],
      [401,'{"error":"FORBIDDEN"}'],
      [401,'{"error":"UNAUTHORIZED","extra":true}'],
      [401,'{"error":"FORBIDDEN","error":"UNAUTHORIZED"}'],
      [401,'{"error":"UNAUTHORIZED","err\\u006fr":"UNAUTHORIZED"}'],
      [401,'<html>gateway</html>',{"Content-Type":"text/html","Cache-Control":"public"}],
      [409,'{"error":"ALREADY_PROVISIONED","extra":true}'],
      [409,'{"error":"UNAUTHORIZED","error":"ALREADY_PROVISIONED"}'],
      [409,'{"error":"CONFLICT"}'],
      [403,'{"error":"CAPTAIN_NOT_ACTIVE"}'],
    ]) {
      reply={status,body,headers};
      const before=calls;
      await rejectsAs(read,502,"OWNER_RESPONSE_INVALID");
      await rejectsAs(write,502,"OPERATION_RESULT_UNKNOWN");
      assert.equal(calls,before+2);
    }
    // A deliberately unfinished response must be released without waiting
    // for its body deadline when no complete receipt could alter settlement.
    const phone = () => issueCustomerPhoneChallenge(base, "+967770000001");
    const beforeAbandoned = calls;
    for (const [invoke, status, expectedStatus, code, method] of [
      ...[418, 404, 409, 429].map(status => [read, status, 502, "OWNER_RESPONSE_INVALID", "GET"]),
      [read, 500, 503, "OWNER_REQUEST_FAILED", "GET"],
      [phone, 401, 502, "OPERATION_RESULT_UNKNOWN", "POST"],
      ...[500, 503, 504].map(status => [write, status, status, "OPERATION_RESULT_UNKNOWN", "POST"]),
    ]) {
      const disconnected = Promise.withResolvers();
      reply = { status, disconnected };
      let watchdog;
      try {
        // Watchdog is shorter than the original 5s body budget; not a
        // production latency target. It proves a stalled body is not awaited.
        const elapsed = new Promise((_, reject) => {
          watchdog = setTimeout(() => reject(new Error("irrelevant body was not released before its deadline: " + status)), 2000);
        });
        await Promise.race([
          Promise.all([rejectsAs(invoke, expectedStatus, code), disconnected.promise]),
          elapsed,
        ]);
        assert.equal(trace.at(-1)[0], method);
      } finally {
        clearTimeout(watchdog);
      }
    }
    assert.equal(calls - beforeAbandoned, 9, "abandoned responses never cause replay");
    reply={status:503,body:'{"error":"OWNER_UNAVAILABLE"}'};
    await rejectsAs(read,503,"OWNER_UNAVAILABLE");
    reply={status:409,body:'{"error":"ALREADY_PROVISIONED"}'};
    await rejectsAs(read,502,"OWNER_RESPONSE_INVALID");
    await rejectsAs(write,409,"ALREADY_PROVISIONED");
    reply={status:401,body:'{"error":"UNAUTHORIZED"}'};
    await rejectsAs(read,401,"UNAUTHORIZED");
    await rejectsAs(write,401,"UNAUTHORIZED");
    reply={status:401,body:'{"error":"FORBIDDEN"}'};
    const before=calls;
    await rejectsAs(() => readPersistentIdentityRole(base,bearer,rotatedBearer,"customer",
      new AbortController().signal, async()=>assert.fail("unverified denial caused rotation"),
      async()=>assert.fail("unverified denial caused handoff")),502,"OWNER_RESPONSE_INVALID");
    assert.equal(calls,before+1);
    const current=principal();
    reply={status:200,body:'{"actorId":"other",'+JSON.stringify(current).slice(1)};
    await rejectsAs(read,502,"OWNER_RESPONSE_INVALID");
    reply={status:201,body:'{"accessToken":"other",'+JSON.stringify(admission()).slice(1)};
    await rejectsAs(write,502,"OPERATION_RESULT_UNKNOWN");
    reply={status:200,body:JSON.stringify(current)};
    assert.deepEqual(await read(),current);
    reply={status:201,body:JSON.stringify(admission())};
    assert.equal((await write()).accessToken,rotatedBearer);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
  }
});

test("phone challenge preserves only a bounded Retry-After header", async () => {
  const issue = () => issueCustomerPhoneChallenge(origin, "+967770000001");
  for (const [header, retryAfterSeconds] of [["47", 47], ["900", 900], ["901", undefined], ["3, 4", undefined]]) {
    await withFetch(async () => new Response('{"error":"PHONE_CHALLENGE_LIMIT"}', {
      status: 429,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "Retry-After": header },
    }), () => assert.rejects(issue, error => error.code === "PHONE_CHALLENGE_LIMIT" &&
      error.retryAfterSeconds === retryAfterSeconds));
  }
});

test("Identity releases irrelevant refusal bodies without reading or retrying", async () => {
  const read = () => readVerifiedIdentitySession(origin, bearer);
  const phone = () => issueCustomerPhoneChallenge(origin, "+967770000001");
  const mutate = () => establishPersistentIdentitySession(origin, bearer);
  for (const [call, status, expectedStatus, code] of [
    [read, 418, 502, "OWNER_RESPONSE_INVALID"],
    [read, 404, 502, "OWNER_RESPONSE_INVALID"],
    [read, 409, 502, "OWNER_RESPONSE_INVALID"],
    [read, 429, 502, "OWNER_RESPONSE_INVALID"],
    [read, 500, 503, "OWNER_REQUEST_FAILED"],
    [phone, 401, 502, "OPERATION_RESULT_UNKNOWN"],
    [mutate, 500, 500, "OPERATION_RESULT_UNKNOWN"],
    [mutate, 503, 503, "OPERATION_RESULT_UNKNOWN"],
  ]) {
    let reads = 0, cancellations = 0, calls = 0;
    const body = new ReadableStream({
      pull(controller) { reads++; controller.close(); },
      cancel() { cancellations++; },
    }, { highWaterMark: 0 });
    await withFetch(async () => {
      calls++;
      return new Response(body, { status, headers: {
        "Content-Type": "application/json", "Cache-Control": "no-store",
      } });
    }, () => rejectsAs(call, expectedStatus, code));
    assert.deepEqual([reads, cancellations, calls], [0, 1, 1], String(status));
  }
});

test("Identity preserves only rejection codes admitted by the dispatched operation", async () => {
  const read = () => readVerifiedIdentitySession(origin,bearer);
  const review = () => reviewOriginalOperatorPermissions(origin,bearer,"operator-a");
  const write = () => changeOriginalOperatorPermission(origin,bearer,"operator-a","finance",{
    state:"ACTIVE",expectedVersion:0,operationId:"permission-fixture",reason:"synthetic audit",
  });
  const phone = () => issueCustomerPhoneChallenge(origin,"+967770000001");
  const rotate = () => rotatePersistentIdentitySession(origin,bearer,familyContext());
  const revoke = () => revokePersistentIdentitySession(origin,bearer,familyContext());
  const cases = [
    [review,403,"FORBIDDEN",403,"FORBIDDEN"],
    [review,404,"NOT_FOUND",404,"NOT_FOUND"],
    [write,404,"NOT_FOUND",404,"NOT_FOUND"],
    [write,403,"FORBIDDEN",403,"FORBIDDEN"],
    [review,404,"FORBIDDEN",502,"OWNER_RESPONSE_INVALID"],
    [read,404,"NOT_FOUND",502,"OWNER_RESPONSE_INVALID"],
    [phone,429,"PHONE_CHALLENGE_LIMIT",429,"PHONE_CHALLENGE_LIMIT"],
    [phone,401,"UNAUTHORIZED",502,"OPERATION_RESULT_UNKNOWN"],
    [phone,429,"INVALID_REQUEST",502,"OPERATION_RESULT_UNKNOWN"],
    [read,429,"PHONE_CHALLENGE_LIMIT",502,"OWNER_RESPONSE_INVALID"],
    [read,405,"METHOD_NOT_ALLOWED",502,"OWNER_RESPONSE_INVALID"],
    [read,400,"INVALID_REQUEST",400,"INVALID_REQUEST"],
    [read,400,"UNAUTHORIZED",502,"OWNER_RESPONSE_INVALID"],
    [read,503,"OWNER_UNAVAILABLE",503,"OWNER_UNAVAILABLE"],
    [read,500,"FORBIDDEN",503,"OWNER_REQUEST_FAILED"],
    [rotate,409,"CONFLICT",409,"CONFLICT"],
    [rotate,409,"ALREADY_PROVISIONED",502,"OPERATION_RESULT_UNKNOWN"],
    [revoke,409,"CONFLICT",502,"OPERATION_RESULT_UNKNOWN"],
    [read,409,"CONFLICT",502,"OWNER_RESPONSE_INVALID"],
  ];
  for (const [run,status,error,expectedStatus,expectedCode] of cases) {
    await withFetch(async()=>response({error},status),
      ()=>rejectsAs(run,expectedStatus,expectedCode));
  }
  for (const value of [null,[],{},{"error":true},{"error":0}]) {
    await withFetch(async()=>response(value,401),
      ()=>rejectsAs(read,502,"OWNER_RESPONSE_INVALID"));
  }
  const row='{"permission":"finance","state":"ACTIVE","version":1,"version":2}';
  await withFetch(async()=>new Response('{"targetActorId":"operator-a","permissions":['+row+']}',
    {headers:{"Content-Type":"application/json","Cache-Control":"no-store"}}),
    ()=>rejectsAs(review,502,"OWNER_RESPONSE_INVALID"));
});

test("the final exact permission revision is reserved for revocation", async () => {
  const target = "operator-123";
  const terminal = Number.MAX_SAFE_INTEGER;
  const command = { state: "ACTIVE", expectedVersion: terminal - 1, operationId: "terminal-permission-op", reason: "Synthetic permission terminal test" };
  await withFetch(async () => assert.fail("terminal grant dispatched"), () =>
    rejectsAs(() => changeOriginalOperatorPermission(origin, bearer, target, "finance", command), 400, "INVALID_REQUEST"));
  const last = { ...command, state: "REVOKED" };
  const result = { targetActorId: target, permission: "finance", state: "REVOKED", version: terminal };
  await withFetch(async (_url, options) => {
    assert.deepEqual(JSON.parse(options.body), last);
    return response(result);
  }, async () => assert.deepEqual(await changeOriginalOperatorPermission(origin, bearer, target, "finance", last),
    { permission: "finance", state: "REVOKED", version: terminal }));
  await withFetch(async () => response({ targetActorId: target, permissions: [{ permission: "finance", state: "ACTIVE", version: terminal }] }),
    () => rejectsAs(() => reviewOriginalOperatorPermissions(origin, bearer, target), 502, "OWNER_RESPONSE_INVALID"));
  await withFetch(async () => response({ targetActorId: target, permissions: [{ permission: "finance", state: "REVOKED", version: terminal }] }),
    async () => assert.deepEqual(await reviewOriginalOperatorPermissions(origin, bearer, target), [{ permission: "finance", state: "REVOKED", version: terminal }]));
});

test("Identity owner JSON admission preserves byte framing and rejects ambiguous representation", async () => {
  const json = JSON.stringify(principal());
  const length = Buffer.byteLength(json);
  const raw = (body, headers = {}) => new Response(body, {
    headers: { "Cache-Control": "no-store", "Content-Type": "application/json", ...headers },
  });
  const invalid = [
    [json, { "Content-Length": String(length - 1) }],
    [json, { "Content-Length": String(length + 1) }],
    [json, { "Content-Length": "0" }],
    [json, { "Content-Length": String(length), "Transfer-Encoding": "chunked" }],
    [json, { "Transfer-Encoding": "gzip" }],
    [json, { "Content-Encoding": "unknown" }],
    [json, { "Content-Encoding": "gzip, br" }],
    [json, { "Content-Type": "application/json; charset=iso-8859-1" }],
    [json, { "Content-Type": "application/json; charset=utf-8; charset=utf-8" }],
    ["\uFEFF" + json, {}],
  ];
  for (const [body, headers] of invalid) {
    await withFetch(async () => raw(body, headers),
      () => rejectsAs(() => readVerifiedIdentitySession(origin, bearer), 502, "OWNER_RESPONSE_INVALID"));
  }
  for (const headers of [
    {}, { "Content-Length": String(length) }, { "Transfer-Encoding": "chunked" },
    { "Content-Type": 'application/json; charset="UTF-8"' }, { "Content-Encoding": "identity" },
  ]) {
    await withFetch(async () => raw(json, headers), async () => {
      assert.equal((await readVerifiedIdentitySession(origin, bearer)).actorId, "actor-123");
    });
  }
  // Unknown mutation receipts must never be turned into definitive refusal or success.
  const change = { state: "ACTIVE", expectedVersion: 0, operationId: "fixture-123", reason: "synthetic audit" };
  const receipt = JSON.stringify({ targetActorId: "operator-target", permission: "operations", state: "ACTIVE", version: 1 });
  for (const [body, status] of [[receipt, 200], ['{"error":"INVALID_REQUEST"}', 400]]) {
    await withFetch(async () => new Response(body, {
      status, headers: { "Cache-Control": "no-store", "Content-Type": "application/json", "Content-Length": "1" },
    }), () => rejectsAs(() => changeOriginalOperatorPermission(origin, bearer, "operator-target", "operations", change),
      502, "OPERATION_RESULT_UNKNOWN"));
  }
  await withFetch(async () => new Response(null, {
    status: 204, headers: { "Cache-Control": "no-store", "Content-Encoding": "gzip" },
  }), () => rejectsAs(() => revokeVerifiedIdentitySession(origin, bearer), 502, "OPERATION_RESULT_UNKNOWN"));
});

test("Identity native HTTP reads bound the decoded gzip representation rather than its wire length", { timeout: 10000 }, async () => {
  const { createServer } = await import("node:http");
  const { once } = await import("node:events");
  const { gzipSync } = await import("node:zlib");
  const valid = JSON.stringify(principal());
  let document = valid;
  const server = createServer((_request, reply) => {
    const wire = gzipSync(document);
    reply.writeHead(200, {
      "Cache-Control": "no-store", "Content-Type": "application/json",
      "Content-Encoding": "gzip", "Content-Length": wire.length,
    });
    reply.end(wire);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = "http://127.0.0.1:" + server.address().port;
    assert.notEqual(gzipSync(valid).length, Buffer.byteLength(valid));
    assert.equal((await readVerifiedIdentitySession(address, bearer)).actorId, "actor-123");
    document = valid + " ".repeat(16384);
    await rejectsAs(() => readVerifiedIdentitySession(address, bearer), 502, "OWNER_RESPONSE_INVALID");
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test("Identity wire admission rejects invalid Unicode and nonintegral numbers before domain interpretation", async () => {
  const { ownerRequest } = await import("./transport.ts");
  const request = () => ownerRequest(origin, "/v1/session", bearer, "GET", 200);
  for (const raw of ['{"nested":["\\ud800"]}', '{"\\udfff":1}', '{"nested":[1.25]}', '{"nested":[1.00000000000000001]}']) {
    await withFetch(async () => new Response(raw, {
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    }), async () => rejectsAs(request, 502, "OWNER_RESPONSE_INVALID"));
  }
  await withFetch(async () => new Response('{"nested":["\\ud83d\\ude00","صنعاء",20e-1]}', {
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  }), async () => assert.deepEqual(await request(), { nested: ["😀", "صنعاء", 2] }));
});

test("Identity admits no late owner receipt before the abort timer runs", async t => {
  for (const operation of ["read", "command"]) {
    for (const phase of ["headers", "metadata", "acquire", "chunk", "end", "decode"]) {
      await t.test(operation + "/" + phase, async t => {
        let elapsed = 0, released = 0, cancelled = 0, reads = 0;
        let ownerSignal;
        const caller = new AbortController();
        const value = operation === "read" ? principal() : admission();
        const bytes = Buffer.from(JSON.stringify(value));
        t.mock.method(performance, "now", () => elapsed);
        const body = {
          locked: false,
          async cancel() { cancelled++; },
          getReader() {
            if (phase === "acquire") elapsed = 12000;
            return {
              async read() {
                reads++;
                if (phase === "chunk" || phase === "end" && reads === 2) elapsed = 12000;
                return reads === 1 ? { done: false, value: bytes } : { done: true };
              },
              async cancel() { cancelled++; },
              releaseLock() { released++; },
            };
          },
        };
        if (phase === "decode") {
          const decode = TextDecoder.prototype.decode;
          t.mock.method(TextDecoder.prototype, "decode", function(...args) {
            elapsed = 12000;
            return decode.apply(this, args);
          });
        }
        t.mock.method(globalThis, "fetch", async (_url, options) => {
          ownerSignal = options.signal;
          if (phase === "headers") elapsed = 12000;
          return {
            status: operation === "read" ? 200 : 201,
            get headers() {
              if (phase === "metadata") elapsed = 12000;
              return new Headers({ "Content-Type": "application/json", "Cache-Control": "no-store" });
            },
            body,
          };
        });
        const call = operation === "read" ?
          () => readVerifiedIdentitySession(origin, bearer, caller.signal) :
          () => admitCurrentCustomerAsMerchant(origin, bearer, caller.signal);
        await rejectsAs(call, 0, operation === "read" ? "OWNER_NETWORK_UNAVAILABLE" : "OPERATION_RESULT_UNKNOWN");
        assert.equal(ownerSignal.aborted, true);
        assert.equal(caller.signal.aborted, false);
        assert.equal(released, ["headers", "metadata"].includes(phase) ? 0 : 1);
        assert.equal(cancelled, ["end", "decode"].includes(phase) ? 0 : 1);
        if (phase === "acquire") assert.equal(reads, 0);
        t.mock.restoreAll();
        await withFetch(async () => response(value, operation === "read" ? 200 : 201),
          async () => assert.deepEqual(await call(), value));
      });
    }
  }
});


test("persistent logout narrows the exact presented refresh family without supplying actor authority", async () => {
  const context = { actorId: "fixture-\u0639, customer", role: "customer", familyId };
  let calls = 0;
  await withFetch(async (url, options) => {
    calls++;
    assert.equal(new URL(url).pathname, "/v1/sessions/refresh");
    assert.equal(options.method, "DELETE");
    assert.equal(options.headers.Authorization, "Bearer " + bearer);
    assert.equal(options.headers["X-Session-Context"], "customer:" + encodeURIComponent(context.actorId) + ":" + familyId);
    assert.equal("body" in options, false);
    return response({error:"SESSION_CONTEXT_CHANGED"},409);
  }, async () => {
    await rejectsAs(() => revokePersistentIdentitySession(origin,bearer,context),409,"SESSION_CONTEXT_CHANGED");
    for (const invalid of [null, {actorId:"",role:"customer"}, {actorId:"a",role:"unknown"}, {actorId:"a\x00",role:"customer"}]) {
      await rejectsAs(() => revokePersistentIdentitySession(origin,bearer,invalid),400,"INVALID_REQUEST");
    }
  });
  assert.equal(calls,1);
  await withFetch(async()=>assert.fail("missing family context reached owner"),
    ()=>rejectsAs(()=>rotatePersistentIdentitySession(origin,bearer,undefined),400,"INVALID_REQUEST"));
});

test("rotation narrows the installed refresh family before any receipt or handoff", async () => {
  const context = { actorId: "fixture-\u0639", role: "merchant", familyId };
  let calls = 0;
  await withFetch(async (url, options) => {
    calls++;
    assert.equal(new URL(url).pathname, "/v1/sessions/refresh");
    assert.equal(options.method, "POST");
    assert.equal(options.headers.Authorization, "Bearer " + bearer);
    assert.equal(options.headers["X-Session-Context"], "merchant:" + encodeURIComponent(context.actorId) + ":" + familyId);
    assert.equal("body" in options, false);
    return response({error:"SESSION_CONTEXT_CHANGED"},409);
  }, async () => {
    await rejectsAs(() => rotatePersistentIdentitySession(origin,bearer,context),409,"SESSION_CONTEXT_CHANGED");
    for (const invalid of [null, {actorId:"",role:"merchant"}, {actorId:"a",role:"unknown"}]) {
      await rejectsAs(() => rotatePersistentIdentitySession(origin,bearer,invalid),400,"INVALID_REQUEST");
    }
  });
  assert.equal(calls,1);
});

test("native family context shares the browser UUID encoding and rejects malformed scopes before dispatch", async () => {
  const familyId = "01234567-89ab-4def-8123-456789abcdef";
  const context = { actorId: "fixture-\u0639:member", role: "customer", familyId };
  let calls = 0;
  await withFetch(async (url, options) => {
    calls++;
    assert.equal(new URL(url).pathname, "/v1/sessions/refresh");
    assert.equal(options.headers["X-Session-Context"], "customer:" + encodeURIComponent(context.actorId) + ":" + familyId);
    assert.equal(options.headers.Authorization, "Bearer " + bearer);
    return response({ error: "SESSION_CONTEXT_CHANGED" }, 409);
  }, async () => {
    for (const operate of [rotatePersistentIdentitySession, revokePersistentIdentitySession]) {
      await rejectsAs(() => operate(origin, bearer, context), 409, "SESSION_CONTEXT_CHANGED");
      for (const invalid of ["", familyId.toUpperCase(), familyId + ":other", null, 42]) {
        await rejectsAs(() => operate(origin, bearer, { ...context, familyId: invalid }), 400, "INVALID_REQUEST");
      }
    }
  });
  assert.equal(calls, 2);
});

test("session family admission rejects inherited and accessor context before any owner dispatch", async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://customer.bthwani.localhost:8081" } });
  t.after(() => previous ? Object.defineProperty(globalThis, "location", previous) : Reflect.deleteProperty(globalThis, "location"));
  const familyId = "01234567-89ab-4def-8123-456789abcdef";
  const context = { actorId: "actor-123", role: "customer", familyId };
  const client = createBrowserIdentitySession("http://identity.bthwani.localhost:3211", "customer");
  const signal = new AbortController().signal;
  let reads = 0;
  const accessor = key => Object.defineProperty({ ...context }, key, { get() { reads++; return context[key]; } });
  const invalid = [Object.create(context), Object.assign([], context),
    accessor("actorId"), accessor("familyId"),
    Object.assign(Object.create({ familyId }), { actorId: context.actorId, role: context.role }),
    new Proxy(context, { getOwnPropertyDescriptor() { throw new Error("unavailable context"); } })];
  await withFetch(async () => assert.fail("Unadmitted family dispatched"), async () => {
    for (const operate of [rotatePersistentIdentitySession, revokePersistentIdentitySession]) {
      for (const value of [...invalid, accessor("role")]) {
        await rejectsAs(() => operate(origin, bearer, value, signal), 400, "INVALID_REQUEST");
      }
    }
    for (const operation of ["observe", "renew", "leave", "authorizeOwner"]) {
      for (const value of invalid) {
        await rejectsAs(() => client[operation](signal, value, ...(operation === "authorizeOwner" ? ["listCurrentCustomerCarts"] : [])), 400, "INVALID_REQUEST");
      }
    }
  });
  assert.equal(reads, 0, "A getter is not a verified own data field");
  const own = Object.assign(Object.create(null), context);
  await withFetch(async (_url, options) => {
    assert.equal(options.headers["X-Session-Context"], "customer:actor-123:" + familyId);
    return response({ error: "SESSION_CONTEXT_CHANGED" }, 409);
  }, async () => {
    for (const operate of [rotatePersistentIdentitySession, revokePersistentIdentitySession]) {
      await rejectsAs(() => operate(origin, bearer, own, signal), 409, "SESSION_CONTEXT_CHANGED");
    }
  });
  await withFetch(async () => response({ enabled: true, session: principal(), familyId, renewalRequired: false }), async () => {
    assert.equal((await client.observe(signal, own)).session.familyId, familyId);
  });
});

test("Identity transport receipts distinguish confirmed origin denial from uncertain mutation", async () => {
  const { ownerRequest } = await import("./transport.ts");
  const issue = () => issueCustomerPhoneChallenge(origin, "+967770000001");
  const verify = () => verifyCustomerPhoneChallenge(origin, "a".repeat(48), "123456");
  for (const run of [issue, verify]) {
    await withFetch(async () => response({error:"FORBIDDEN"},403),
      () => rejectsAs(run,403,"FORBIDDEN"));
    for (const [body,status] of [[{error:"FORBIDDEN",extra:true},403],[{error:"FORBIDDEN"},400],
      [{error:"VERIFICATION_REQUIRED"},403],[{error:"FORBIDDEN"},503]]) {
      await withFetch(async () => response(body,status),
        () => rejectsAs(run,status>=500?status:502,"OPERATION_RESULT_UNKNOWN"));
    }
    await withFetch(async () => {throw new TypeError("Failed to fetch");},
      () => rejectsAs(run,0,"OPERATION_RESULT_UNKNOWN"));
  }
  for (const run of [
    () => readVerifiedIdentitySession(origin,bearer),
    () => revokeVerifiedIdentitySession(origin,bearer),
    () => establishPersistentIdentitySession(origin,bearer),
    () => rotatePersistentIdentitySession(origin,bearer,familyContext()),
    () => revokePersistentIdentitySession(origin,bearer,familyContext()),
    () => admitCurrentCustomerAsMerchant(origin,bearer),
    () => resumeCurrentCustomerMerchantSession(origin,bearer),
    () => admitCurrentCustomerAsCaptain(origin,bearer),
    () => resumeCurrentCustomerCaptainSession(origin,bearer),
  ]) {
    await withFetch(async () => response({error:"FORBIDDEN"},403), async () => {
      await assert.rejects(run, error => error instanceof IdentityClientError &&
        error.status === 403 && error.code === "FORBIDDEN" && !isIdentitySessionDenied(error));
    });
  }
  for (const [status, code] of [[400,"INVALID_REQUEST"], [401,"UNAUTHORIZED"], [403,"FORBIDDEN"], [503,"OWNER_UNAVAILABLE"]]) {
    for (const path of ["/v1/unknown", "/v1/customer-auth/phone-challenges"]) {
      await withFetch(async () => response({ error: code }, status),
        () => rejectsAs(() => ownerRequest(origin, path, bearer, "GET", 200),
          status === 503 ? 503 : 502, status === 503 ? "OWNER_REQUEST_FAILED" : "OWNER_RESPONSE_INVALID"));
    }
  }
});

test("Identity bearer refusal requires the exact contracted challenge", async () => {
  const read = () => readVerifiedIdentitySession(origin, bearer);
  const mutate = () => establishPersistentIdentitySession(origin, bearer);
  for (const [call, invalid] of [[read,"OWNER_RESPONSE_INVALID"],[mutate,"OPERATION_RESULT_UNKNOWN"]]) {
    for (const challenge of [null,'Bearer realm="wlt"','Basic realm="identity"','Bearer realm="identity", Bearer realm="identity"']) {
      const headers = challenge === null ? {} : {"WWW-Authenticate":challenge};
      await withFetch(async () => new Response(JSON.stringify({error:"UNAUTHORIZED"}), {status:401, headers:{"Content-Type":"application/json","Cache-Control":"no-store",...headers}}),
        () => rejectsAs(call,502,invalid));
    }
    await withFetch(async () => response({error:"UNAUTHORIZED"},401,{"WWW-Authenticate":'Bearer realm="identity"'}),
      () => rejectsAs(call,401,"UNAUTHORIZED"));
  }
  await withFetch(async () => new Response(JSON.stringify({error:"UNAUTHORIZED"}), {status:401, headers:{"Content-Type":"application/json","Cache-Control":"no-store"}}),
    () => rejectsAs(() => verifyCustomerPhoneChallenge(origin,"a".repeat(48),"123456"),401,"UNAUTHORIZED"));
});
test("rotation publishes only the earliest owner access deadline and preserves acknowledged storage on elapsed local time", async () => {
  const now = Date.now();
  const previous = Buffer.alloc(32, 35).toString("base64url");
  const next = Buffer.alloc(32, 39).toString("base64url");
  const originalNow = Date.now;
  for (const elapsed of [false, true]) {
    const issuedExpiry = new Date(now + 1000).toISOString();
    const issued = { ...admission(), familyId, sessionExpiresAt: issuedExpiry, refreshToken: next,
      refreshExpiresAt: new Date(now + 60000).toISOString() };
    const readback = { ...principal(), familyId, sessionExpiresAt: new Date(now + 30000).toISOString() };
    const calls = [];
    let committed = 0;
    try {
      Date.now = () => now;
      await withFetch(async (_url, options) => {
        calls.push(options.method);
        if (options.method === "POST") return response(issued);
        if (options.method === "GET" && options.headers.Authorization === "Bearer " + bearer) {
          return response({ error: "UNAUTHORIZED" }, 401);
        }
        if (options.method === "GET") return response(readback);
        assert.fail("acknowledged rotation must not be revoked by local expiry");
      }, async () => {
        const read = () => readPersistentIdentityRole(origin, bearer, previous, "customer",
          new AbortController().signal, async () => {}, async () => {
            committed++;
            if (elapsed) Date.now = () => now + 1001;
            return true;
          }, readback.actorId, familyId);
        if (elapsed) await rejectsAs(read, 0, "OWNER_RESPONSE_STALE");
        else assert.deepEqual(await read(), { bearer: rotatedBearer,
          session: { ...readback, sessionExpiresAt: issuedExpiry } });
      });
    } finally { Date.now = originalNow; }
    assert.equal(committed, 1);
    assert.deepEqual(calls, elapsed ? ["GET", "POST", "GET"] : ["GET", "POST", "GET", "GET"]);
  }
});

test("owner grant refuses missing, foreign-role and unknown operation before any transport", async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://captain.bthwani.localhost:8083" } });
  t.after(() => previous ? Object.defineProperty(globalThis, "location", previous) : Reflect.deleteProperty(globalThis, "location"));
  const client = createBrowserIdentitySession("http://identity.bthwani.localhost:3211", "captain");
  const context = { actorId: "captain-a", familyId: "12345678-1234-4234-8234-123456789abc" };
  await withFetch(async () => assert.fail("invalid operation dispatched"), async () => {
    for (const operation of [undefined, null, "getCurrentCustomerCart", "unknown", {}]) {
      await rejectsAs(() => client.authorizeOwner(new AbortController().signal, context, operation), 400, "INVALID_REQUEST");
    }
  });
});

const passkeyTestToken = "A".repeat(43);
test('Passkey request and option boundaries preserve the current ceremony restrictions',async()=>{
 const {parsePasskeyOptions,parseInitialOperatorOptions,validAssertion,validInitialOperatorPayload}=await import('./index.ts');
 const cred={type:'public-key',id:'id',rawId:'id',response:{}};
 const auth={ceremonyId:passkeyTestToken,credential:cred};
 const reg={proof:passkeyTestToken,...auth};
 assert.equal(validAssertion(auth),true);
 assert.equal(validInitialOperatorPayload({proof:passkeyTestToken},false),true);
 assert.equal(validInitialOperatorPayload(reg,true),true);
 for(const item of [null,[],{}, {...auth,extra:1},{...auth,ceremonyId:'short'},{...auth,credential:null},{...auth,credential:[]},{...auth,credential:{...cred,type:'bad'}},{...auth,credential:{...cred,id:''}},{...auth,credential:{...cred,rawId:''}},{...auth,credential:{...cred,response:[]}}]) assert.equal(validAssertion(item),false);
 for(const item of [null,[],{}, {...reg,extra:true},{...reg,proof:'short'},{...reg,ceremonyId:'short'},{...reg,credential:null},{...reg,credential:{...cred,type:'bad'}},{...reg,credential:{...cred,id:''}},{...reg,credential:{...cred,rawId:''}},{...reg,credential:{...cred,response:null}}]) assert.equal(validInitialOperatorPayload(item,true),false);
 const authOptions={ceremonyId:passkeyTestToken,options:{publicKey:{challenge:passkeyTestToken,rpId:'localhost',userVerification:'required'}}};
 assert.deepEqual(parsePasskeyOptions(authOptions),authOptions);
 for(const item of [null,{}, {...authOptions,ceremonyId:'A'.repeat(44)},{...authOptions,options:{publicKey:{...authOptions.options.publicKey,challenge:'short'}}},{...authOptions,options:{publicKey:{...authOptions.options.publicKey,challenge:'A'.repeat(1025)}}},{...authOptions,options:{publicKey:{...authOptions.options.publicKey,challenge:'!'.repeat(43)}}},{...authOptions,options:{publicKey:{...authOptions.options.publicKey,rpId:'other'}}},{...authOptions,options:{publicKey:{...authOptions.options.publicKey,userVerification:'preferred'}}}]) assert.equal(parsePasskeyOptions(item),null);
 const key={challenge:passkeyTestToken,rp:{id:'localhost'},authenticatorSelection:{userVerification:'required',residentKey:'required'},user:{id:passkeyTestToken}};
 const registration={ceremonyId:passkeyTestToken,options:{publicKey:key}};
 assert.deepEqual(parseInitialOperatorOptions(registration),registration);
 for(const item of [null,{}, {...registration,ceremonyId:'bad'},{...registration,options:{publicKey:{...key,challenge:'bad'}}},{...registration,options:{publicKey:{...key,rp:{id:'other'}}}},{...registration,options:{publicKey:{...key,authenticatorSelection:{...key.authenticatorSelection,userVerification:'preferred'}}}},{...registration,options:{publicKey:{...key,authenticatorSelection:{...key.authenticatorSelection,residentKey:'preferred'}}}},{...registration,options:{publicKey:{...key,user:{id:'bad'}}}}]) assert.equal(parseInitialOperatorOptions(item),null);
});

test("ceremony admission refuses ambiguous envelopes and noncanonical owner random values", async () => {
 const {parsePasskeyOptions,parseInitialOperatorOptions,validAssertion,validInitialOperatorPayload}=await import('./index.ts');
 const alias=passkeyTestToken.slice(0,-1)+'B';
 const auth={ceremonyId:passkeyTestToken,options:{publicKey:{challenge:passkeyTestToken,rpId:'localhost',userVerification:'required'}}};
 const key={challenge:passkeyTestToken,rp:{id:'localhost'},authenticatorSelection:{userVerification:'required',residentKey:'required'},user:{id:passkeyTestToken}};
 const registration={ceremonyId:passkeyTestToken,options:{publicKey:key}};
 for (const candidate of [{...auth,extra:true},{...auth,ceremonyId:alias},{...auth,options:{publicKey:{...auth.options.publicKey,challenge:alias}}},{...auth,options:{publicKey:{...auth.options.publicKey,challenge:'A'.repeat(45)}}}]) assert.equal(parsePasskeyOptions(candidate),null);
 for (const candidate of [{...registration,extra:true},{...registration,ceremonyId:alias},{...registration,options:{publicKey:{...key,challenge:alias}}},{...registration,options:{publicKey:{...key,user:{id:alias}}}}]) assert.equal(parseInitialOperatorOptions(candidate),null);
 const credential={type:'public-key',id:'id',rawId:'id',response:{}};
 assert.equal(validAssertion({ceremonyId:alias,credential}),false);
 assert.equal(validInitialOperatorPayload({proof:alias},false),false);
 assert.equal(validInitialOperatorPayload({proof:passkeyTestToken,ceremonyId:alias,credential},true),false);
});

test("canonical WebAuthn binary admission shares all padding widths and exact decoded bounds", async () => {
  const { parsePasskeyOptions, parseInitialOperatorOptions } = await import("./index.ts");
  const challenge = length => Buffer.alloc(length, 255).toString("base64url");
  const auth = value => ({ ceremonyId: passkeyTestToken, options: { publicKey: {
    challenge: value, rpId: "localhost", userVerification: "required",
  } } });
  const registration = id => ({ ceremonyId: passkeyTestToken, options: { publicKey: {
    challenge: passkeyTestToken, rp: { id: "localhost" },
    authenticatorSelection: { userVerification: "required", residentKey: "required" }, user: { id },
  } } });
  for (const size of [32, 33, 34, 766, 767, 768]) {
    const value = auth(challenge(size));
    assert.deepEqual(parsePasskeyOptions(value), value);
  }
  for (const value of [challenge(31), challenge(769), challenge(32) + "=", challenge(32) + "\n", "A".repeat(200000)]) {
    assert.equal(parsePasskeyOptions(auth(value)), null);
  }
  for (const size of [16, 17, 18, 62, 63, 64]) {
    const value = registration(challenge(size));
    assert.deepEqual(parseInitialOperatorOptions(value, "recovery"), value);
  }
  for (const value of [challenge(15), challenge(65), challenge(16) + "=", challenge(16) + "\n"]) {
    assert.equal(parseInitialOperatorOptions(registration(value), "recovery"), null);
  }
});

test("browser passkey option admission rejects extra ceremony envelope members", async () => {
 const {parsePasskeyOptions,parseInitialOperatorOptions}=await import('./index.ts');
 const auth={ceremonyId:passkeyTestToken,options:{publicKey:{challenge:passkeyTestToken,rpId:"localhost",userVerification:"required"},extra:true}};
 const registration={ceremonyId:passkeyTestToken,options:{publicKey:{challenge:passkeyTestToken,rp:{id:"localhost"},authenticatorSelection:{userVerification:"required",residentKey:"required"},user:{id:passkeyTestToken}},extra:true}};
 assert.equal(parsePasskeyOptions(auth),null);
 assert.equal(parseInitialOperatorOptions(registration),null);
});

test("Operator passkey uses direct Identity routes and confirms installed family", async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://localhost:13000" } });
  t.after(() => previous ? Object.defineProperty(globalThis, "location", previous) : Reflect.deleteProperty(globalThis, "location"));
  const owner = "http://identity.bthwani.localhost:3211";
  const client = createBrowserIdentitySession(owner, "operator");
  const guest = { enabled: true, session: null, familyId: null, renewalRequired: false };
  const session = { ...principal(), role: "operator" };
  const familyId = "01234567-89ab-4def-8123-456789abcdef";
  const installed = { enabled: true, session, familyId, renewalRequired: false };
  const options = { ceremonyId: passkeyTestToken, options: { publicKey: { rpId: "localhost", challenge: passkeyTestToken, userVerification: "required" } } };
  const assertion = { ceremonyId: options.ceremonyId, credential: { id: "id", rawId: "id", type: "public-key", response: { signature: "signed" } } };
  const signal = new AbortController().signal;
  let state = guest;
  const paths = [];
  await withFetch(async (url, init) => {
    assert.equal(init.credentials, "include");
    assert.equal(init.redirect, "error");
    assert.equal(init.cache, "no-store");
    assert.equal(init.headers["X-Bthwani-Session"], "1");
    assert.equal(init.headers.Authorization, undefined);
    assert.equal(new URL(url).origin, owner);
    const path = new URL(url).pathname;
    paths.push(path);
    if (path === "/v1/browser/sessions/current") {
      assert.equal(init.method, "GET");
      assertion.credential.response.signature = "replacement";
      return response(state);
    }
    assert.equal(init.method, "POST");
    if (path.endsWith("/options")) {
      assert.equal(init.body, undefined);
      return response(options);
    }
    assert.equal(path, "/v1/browser/sessions/passkey");
    assert.equal(JSON.parse(init.body).credential.response.signature, "signed");
    state = installed;
    return response(installed);
  }, async () => {
    assert.deepEqual(await client.beginPasskey(signal), options);
    assertion.credential.response.signature = "signed";
    assert.deepEqual(await client.verifyPasskey(assertion, signal), { ...session, familyId });
    await rejectsAs(() => client.beginPasskey(signal), 409, "SIGN_OUT_REQUIRED");
    await rejectsAs(() => client.verifyPasskey(assertion, signal), 409, "SIGN_OUT_REQUIRED");
  });
  assert.deepEqual(paths, ["/v1/browser/sessions/current", "/v1/browser/sessions/passkey/options", "/v1/browser/sessions/current", "/v1/browser/sessions/passkey", "/v1/browser/sessions/current", "/v1/browser/sessions/current", "/v1/browser/sessions/current"]);
});

test("Operator passkey rejects foreign authority and missing cookie installation", async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://localhost:13000" } });
  t.after(() => previous ? Object.defineProperty(globalThis, "location", previous) : Reflect.deleteProperty(globalThis, "location"));
  const owner = "http://identity.bthwani.localhost:3211";
  const client = createBrowserIdentitySession(owner, "operator");
  const signal = new AbortController().signal;
  const assertion = { ceremonyId: passkeyTestToken, credential: { id: "id", rawId: "id", type: "public-key", response: {} } };
  const guest = { enabled: true, session: null, familyId: null, renewalRequired: false };
  const installed = { enabled: true, session: { ...principal(), role: "operator" }, familyId: "01234567-89ab-4def-8123-456789abcdef", renewalRequired: false };
  const phone = createBrowserIdentitySession(owner, "customer");
  await withFetch(async () => assert.fail("invalid request reached Identity"), async () => {
    await rejectsAs(() => phone.beginPasskey(signal), 400, "INVALID_REQUEST");
    await rejectsAs(() => phone.verifyPasskey(assertion, signal), 400, "INVALID_REQUEST");
    await rejectsAs(() => client.verifyPasskey({ ...assertion, extra: true }, signal), 400, "INVALID_REQUEST");
    await rejectsAs(() => client.verifyPasskey({ ...assertion, credential: { ...assertion.credential, response: { padding: "x".repeat(65536) } } }, signal), 400, "INVALID_REQUEST");
    for (const origin of ["http://localhost:13001", "http://127.0.0.1:13000", "http://operator.bthwani.localhost:13000"]) {
      Object.defineProperty(globalThis, "location", { configurable: true, value: { origin } });
      await rejectsAs(() => client.beginPasskey(signal), 503, "OWNER_UNAVAILABLE");
    }
  });
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://localhost:13000" } });
  let commands = 0;
  await withFetch(async (_url, init) => {
    if (init.method === "GET") return response(guest);
    commands++;
    return response(installed);
  }, () => rejectsAs(() => client.verifyPasskey(assertion, signal), 0, "OPERATION_RESULT_UNKNOWN"));
  assert.equal(commands, 1);
  await withFetch(async (_url, init) => init.method === "GET" ? response(guest) : response({ error: "SIGN_OUT_REQUIRED" }, 409),
    () => rejectsAs(() => client.verifyPasskey(assertion, signal), 409, "SIGN_OUT_REQUIRED"));
  await withFetch(async (_url, init) => init.method === "GET" ? response(guest) : response({ ceremonyId: passkeyTestToken, options: { publicKey: { challenge: passkeyTestToken, rpId: "foreign", userVerification: "required" } } }),
    () => rejectsAs(() => client.beginPasskey(signal), 502, "OPERATION_RESULT_UNKNOWN"));
});
test("Operator workspace reads one current owner snapshot and never accepts a replaced family", async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://localhost:13000" } });
  t.after(() => previous ? Object.defineProperty(globalThis, "location", previous) : Reflect.deleteProperty(globalThis, "location"));
  const client = createBrowserIdentitySession("http://identity.bthwani.localhost:3211", "operator");
  const session = { ...principal(), role: "operator" };
  const familyId = "01234567-89ab-4def-8123-456789abcdef";
  const expected = { actorId: session.actorId, familyId };
  const signal = new AbortController().signal;
  const receipt = { session, familyId, grants: ["finance", "operations"], originalOperator: true };
  let calls = 0;
  await withFetch(async (url, init) => {
    calls++;
    assert.equal(url, "http://identity.bthwani.localhost:3211/v1/browser/operators/me/access");
    assert.equal(init.method, "GET");
    assert.equal(init.credentials, "include");
    assert.equal(init.headers.Authorization, undefined);
    assert.equal(init.headers["X-Session-Context"], "operator:" + session.actorId + ":" + familyId);
    return response(receipt);
  }, async () => assert.deepEqual(await client.readOperatorAccess(signal, expected), { session: { ...session, familyId }, grants: receipt.grants, originalOperator: true }));
  assert.equal(calls, 1);
  for (const candidate of [{ ...receipt, grants: ["finance", "finance"] }, { ...receipt, grants: ["admin"] }, { ...receipt, originalOperator: 1 }, { ...receipt, session: null }, { ...receipt, bearer: "extra" }]) {
    await withFetch(async () => response(candidate), () => rejectsAs(() => client.readOperatorAccess(signal, expected), 502, "OWNER_RESPONSE_INVALID"));
  }
  await withFetch(async () => response({ ...receipt, familyId: "11234567-89ab-4def-8123-456789abcdef" }), () => rejectsAs(() => client.readOperatorAccess(signal, expected), 409, "SESSION_CONTEXT_CHANGED"));
  await withFetch(async () => response({ error: "SESSION_CONTEXT_CHANGED" }, 409), () => rejectsAs(() => client.readOperatorAccess(signal, expected), 409, "SESSION_CONTEXT_CHANGED"));
  await withFetch(async () => assert.fail("foreign role reached owner"), () => rejectsAs(() => createBrowserIdentitySession("http://identity.bthwani.localhost:3211", "customer").readOperatorAccess(signal, expected), 400, "INVALID_REQUEST"));
});
test("Operator permission read and write share canonical owner receipts and exact browser family", async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://localhost:13000" } });
  t.after(() => previous ? Object.defineProperty(globalThis, "location", previous) : Reflect.deleteProperty(globalThis, "location"));
  const origin = "http://identity.bthwani.localhost:3211";
  const client = createBrowserIdentitySession(origin, "operator");
  const session = { ...principal(), role: "operator" };
  const familyId = "01234567-89ab-4def-8123-456789abcdef";
  const expected = { actorId: session.actorId, familyId };
  const signal = new AbortController().signal;
  const target = "operator-target";
  const path = origin + "/v1/browser/operators/" + target + "/permissions";
  const command = { state: "ACTIVE", expectedVersion: 0, operationId: "permission-test-01", reason: "Explicit synthetic Finance grant" };
  const receipt = { permission: "finance", state: "ACTIVE", version: 1 };
  const installed = { enabled: true, session, familyId, renewalRequired: false };
  const writes = [];
  let changed = false;
  const review = () => client.reviewOperatorPermissions(signal, expected, target);
  const write = () => client.changeOperatorPermission(signal, expected, target, "finance", command);
  await withFetch(async (url, init) => {
    assert.equal(init.credentials, "include");
    assert.equal(init.headers.Authorization, undefined);
    if (String(url).endsWith("/sessions/current")) {
      return response(changed ? { ...installed, familyId: "11234567-89ab-4def-8123-456789abcdef" } : installed);
    }
    assert.equal(init.headers["X-Session-Context"], "operator:" + session.actorId + ":" + familyId);
    if (init.method === "GET") {
      assert.equal(String(url), path);
      return response({ targetActorId: target, permissions: [receipt] });
    }
    assert.equal(init.method, "PATCH");
    assert.equal(String(url), path + "/finance");
    writes.push(JSON.parse(init.body));
    return response({ targetActorId: target, ...receipt });
  }, async () => {
    const revisions = await review();
    assert.deepEqual(revisions, [receipt]);
    assert.ok(Object.isFrozen(revisions));
    assert.equal(Reflect.set(revisions, "0", { ...receipt, state: "REVOKED" }), false);
    assert.deepEqual(await write(), receipt);
    assert.deepEqual(await write(), receipt);
    changed = true;
    await rejectsAs(review, 409, "SESSION_CONTEXT_CHANGED");
    await rejectsAs(write, 0, "OPERATION_RESULT_UNKNOWN");
  });
  assert.deepEqual(writes, [command, command, command]);
  for (const status of [401, 403, 404, 409]) {
    const error = { 401: "UNAUTHORIZED", 403: "FORBIDDEN", 404: "NOT_FOUND", 409: "CONFLICT" }[status];
    await withFetch(async () => response({ error }, status), () => rejectsAs(write, status, error));
  }
  await withFetch(async () => response({ targetActorId: "foreign", ...receipt }), () => rejectsAs(write, 502, "OPERATION_RESULT_UNKNOWN"));
  await withFetch(async () => assert.fail("foreign permission command reached owner"), async () => {
    await rejectsAs(() => client.changeOperatorPermission(signal, expected, target, "admin", command), 400, "INVALID_REQUEST");
    await rejectsAs(() => client.reviewOperatorPermissions(signal, expected, "../foreign"), 400, "INVALID_REQUEST");
    await rejectsAs(() => createBrowserIdentitySession(origin, "customer").changeOperatorPermission(signal, expected, target, "finance", command), 400, "INVALID_REQUEST");
  });
});

test("Operator enrollment uses only direct Identity proof routes", async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://localhost:13000" } });
  t.after(() => previous ? Object.defineProperty(globalThis, "location", previous) : Reflect.deleteProperty(globalThis, "location"));
  const owner = "http://identity.bthwani.localhost:3211";
  const client = createBrowserIdentitySession(owner, "operator");
  const guest = { enabled: true, session: null, familyId: null, renewalRequired: false };
  const proof = passkeyTestToken;
  const options = { ceremonyId: proof, options: { publicKey: { challenge: proof, rp: {id: "localhost"}, authenticatorSelection: {userVerification: "required", residentKey: "required"}, user: {id: proof} } } };
  const input = { proof, ceremonyId: proof, credential: { id: "id", rawId: "id", type: "public-key", response: {} } };
  const signal = new AbortController().signal;
  for (const mode of ["initial", "recovery"]) {
    const base = "/v1/browser/operators/passkey/" + (mode === "initial" ? "bootstrap" : "recovery");
    const field = mode === "initial" ? "registered" : "recovered";
    const status = mode === "initial" ? 201 : 200;
    let writes = 0;
    await withFetch(async (url, init) => {
      assert.equal(new URL(url).origin, owner);
      assert.equal(init.credentials, "include");
      assert.equal(init.headers.Authorization, undefined);
      assert.equal(init.headers["X-Bthwani-Session"], "1");
      const path = new URL(url).pathname;
      if (path === "/v1/browser/sessions/current") return response(guest);
      assert.equal(init.method, "POST");
      if (path === base + "/options") { assert.deepEqual(JSON.parse(init.body), {proof}); return response(options); }
      assert.equal(path, base);
      assert.deepEqual(JSON.parse(init.body), input);
      writes++;
      return response({[field]: true}, status);
    }, async () => {
      assert.deepEqual(await client.beginEnrollment(mode, proof, signal), options);
      await client.finishEnrollment(mode, input, signal);
    });
    assert.equal(writes, 1);
    await withFetch(async (_url, init) => init.method === "GET" ? response(guest) : response({[field]: true, extra: true}, status),
      () => rejectsAs(() => client.finishEnrollment(mode, input, signal), 502, "OPERATION_RESULT_UNKNOWN"));
    await withFetch(async (_url, init) => init.method === "GET" ? response(guest) : response({error: "UNAUTHORIZED"}, 401),
      () => rejectsAs(() => client.finishEnrollment(mode, input, signal), 401, "UNAUTHORIZED"));
  }
  const { parseInitialOperatorOptions } = await import("./index.ts");
  for (const length of [16, 32, 64]) {
    const key = {...options.options.publicKey, user: {id: Buffer.alloc(length, 17).toString("base64url")}};
    const registration = {...options, options: {publicKey: key}};
    assert.deepEqual(parseInitialOperatorOptions(registration, "recovery"), registration);
    if (length !== 32) assert.equal(parseInitialOperatorOptions(registration), null);
  }
  for (const length of [15, 65]) {
    const key = {...options.options.publicKey, user: {id: Buffer.alloc(length, 17).toString("base64url")}};
    assert.equal(parseInitialOperatorOptions({...options, options: {publicKey: key}}, "recovery"), null);
  }
  await withFetch(async () => assert.fail("invalid enrollment reached owner"), async () => {
    await rejectsAs(() => client.beginEnrollment("initial", "invalid", signal), 400, "INVALID_REQUEST");
    await rejectsAs(() => client.finishEnrollment("initial", {...input, extra: true}, signal), 400, "INVALID_REQUEST");
    await rejectsAs(() => createBrowserIdentitySession(owner, "customer").beginEnrollment("initial", proof, signal), 400, "INVALID_REQUEST");
  });
});


test("direct Operator enrollment distinguishes exact refusal from malformed or unknown owner receipts", async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://localhost:13000" } });
  t.after(() => previous ? Object.defineProperty(globalThis, "location", previous) : Reflect.deleteProperty(globalThis, "location"));
  const client = createBrowserIdentitySession("http://identity.bthwani.localhost:3211", "operator");
  const guest = { enabled: true, session: null, familyId: null, renewalRequired: false };
  const proof = Buffer.alloc(32, 10).toString("base64url");
  const ceremonyId = Buffer.alloc(32, 11).toString("base64url");
  const input = { proof, ceremonyId, credential: { id: "id", rawId: "id", type: "public-key", response: {} } };
  const raw = (body, status, headers = {}) => new Response(body, {
    status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
  });
  for (const mode of ["initial", "recovery"]) {
    const field = mode === "initial" ? "registered" : "recovered";
    const status = mode === "initial" ? 201 : 200;
    const signal = AbortSignal.timeout(5000);
    const finish = () => client.finishEnrollment(mode, input, signal);
    for (const [make, expected, code] of [
      [() => response({ error: "INVALID_REQUEST" }, 400), 400, "INVALID_REQUEST"],
      [() => response({ error: "UNAUTHORIZED" }, 401), 401, "UNAUTHORIZED"],
      [() => response({ error: "OTHER" }, 400), 502, "OPERATION_RESULT_UNKNOWN"],
      [() => response({ error: "UNAUTHORIZED", extra: true }, 401), 502, "OPERATION_RESULT_UNKNOWN"],
      [() => response({ error: "OWNER_UNAVAILABLE" }, 503), 503, "OPERATION_RESULT_UNKNOWN"],
      [() => response({ error: "OTHER" }, 418), 502, "OPERATION_RESULT_UNKNOWN"],
      [() => response({ [field]: true }, 202), 502, "OPERATION_RESULT_UNKNOWN"],
      [() => response({ [field]: false }, status), 502, "OPERATION_RESULT_UNKNOWN"],
      [() => response({ [field]: true, extra: "x".repeat(65536) }, status), 502, "OPERATION_RESULT_UNKNOWN"],
      [() => raw('{"' + field + '":false,"' + field + '":true}', status), 502, "OPERATION_RESULT_UNKNOWN"],
      [() => response({ [field]: true }, status, {"Cache-Control":"public"}), 502, "OPERATION_RESULT_UNKNOWN"],
      [() => response({ [field]: true }, status, {"Content-Type":"text/html"}), 502, "OPERATION_RESULT_UNKNOWN"],
      [() => { throw Error("connection lost"); }, 0, "OPERATION_RESULT_UNKNOWN"],
    ]) {
      let dispatched = 0;
      await withFetch(async (_url, init) => {
        if (init.method === "GET") return response(guest);
        dispatched++;
        return make();
      }, () => rejectsAs(finish, expected, code));
      assert.equal(dispatched, 1, mode + " must not replay a ceremony");
    }
    await withFetch(async () => response({ ...guest, renewalRequired: true }),
      () => rejectsAs(finish, 409, "SIGN_OUT_REQUIRED"));
  }
});

test("owner grant expiry clock cannot regain authority across wall correction or clock discontinuity", t => {
  let wall = 100000, mono = 100;
  t.mock.method(Date, "now", () => wall);
  t.mock.method(performance, "now", () => mono);
  const current = createIdentityExpiryClock();
  assert.equal(current(), 100000);
  wall = 99000; mono = 1100;
  assert.equal(current(), 101000);
  wall = 120000; mono = 1200;
  assert.equal(current(), 120000);
  wall = 100000; mono = 2200;
  assert.equal(current(), 121000);
  mono = 2100;
  assert.equal(current(), Infinity);
  mono = 2300;
  assert.equal(current(), Infinity);
});

test("Identity expiry retires permanently for invalid initial or later monotonic samples", t => {
  let mono = 0;
  const wall = 100000;
  t.mock.method(Date, "now", () => wall);
  t.mock.method(performance, "now", () => mono);
  for (const invalid of [-1, NaN, Infinity, -Infinity]) {
    mono = invalid;
    const initial = createIdentityExpiryClock();
    mono = 100;
    assert.equal(initial(), Infinity, "invalid initial sample must permanently retire the clock");
    const later = createIdentityExpiryClock();
    assert.equal(later(), wall);
    mono = invalid;
    assert.equal(later(), Infinity);
    mono = 200;
    assert.equal(later(), Infinity);
  }
});

test("Operator browser projections and grants cannot regain expired authority after a wall clock rollback", async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://localhost:13000" } });
  t.after(() => previous ? Object.defineProperty(globalThis, "location", previous) : Reflect.deleteProperty(globalThis, "location"));
  const start = Date.now();
  let wall = start, mono = 0;
  t.mock.method(Date, "now", () => wall);
  t.mock.method(performance, "now", () => mono);
  const familyId = "01234567-89ab-4def-8123-456789abcdef";
  const session = { ...principal(), role: "operator", sessionExpiresAt: new Date(start + 1000).toISOString() };
  const expected = { actorId: session.actorId, familyId };
  const state = { enabled: true, session, familyId, renewalRequired: false };
  const access = { session, familyId, grants: ["catalog"], originalOperator: true };
  const signal = new AbortController().signal;
  const client = createBrowserIdentitySession("http://identity.bthwani.localhost:3211", "operator");
  await withFetch(async () => response(access), () => client.readOperatorAccess(signal, expected));
  mono = 1000;
  wall = start - 1000;
  await withFetch(async () => response(access), () => rejectsAs(() => client.readOperatorAccess(signal, expected), 502, "OWNER_RESPONSE_INVALID"));
  await withFetch(async () => response(state), () => rejectsAs(() => client.observe(signal, expected), 502, "OWNER_RESPONSE_INVALID"));
  await withFetch(async (_url, init) => {
    assert.equal(init.method, "GET", "expired session must not issue a grant");
    return response(state);
  }, () => rejectsAs(() => client.authorizeOwner(signal, expected, "listOperatorCatalogVerticals"), 502, "OWNER_RESPONSE_INVALID"));
});

test("Identity canonical owner grant wire format is shared with issuance admission",async t=>{
  const previous=Object.getOwnPropertyDescriptor(globalThis,"location");
  Object.defineProperty(globalThis,"location",{configurable:true,value:{origin:"http://customer.bthwani.localhost:8081"}});
  t.after(()=>previous?Object.defineProperty(globalThis,"location",previous):Reflect.deleteProperty(globalThis,"location"));
  const grant=Buffer.alloc(68,9).toString("base64url");
  const session=principal(),familyId="01234567-89ab-4def-8123-456789abcdef";
  const expected={actorId:session.actorId,familyId};
  const client=createBrowserIdentitySession("http://identity.bthwani.localhost:3211","customer");
  const expiresAt=Date.now()+15000;
  assert.equal(isIdentityOwnerGrant(grant),true);
  let coerced=0;
  assert.equal(isIdentityOwnerGrant({toString(){coerced++;return grant}}),false);
  assert.equal(coerced,0);
  for(const invalid of [null,123,new String(grant),[grant],{},grant+"\n",grant+"=",grant.slice(0,-1),grant.slice(0,-1)+"B",Buffer.alloc(32,9).toString("base64url")]){
    assert.equal(isIdentityOwnerGrant(invalid),false);
    await withFetch(async(_url,options)=>options.method==="GET"?response({enabled:true,session,familyId,renewalRequired:false}):response({grant:invalid,expiresAt:new Date(expiresAt).toISOString()}),async()=>{
      if(invalid instanceof String)return; // JSON serialization changes boxed strings to primitive wire values.
      await rejectsAs(()=>client.authorizeOwner(new AbortController().signal,expected,"listCurrentCustomerCarts"),502,"OWNER_RESPONSE_INVALID");
    });
  }
});

test("session context loss never conflates replacement, revocation or unverified refusal", async () => {
  for (const status of [0, 400, 401, 403, 409, 500, 503]) {
    for (const code of ["UNAUTHORIZED", "SESSION_CONTEXT_CHANGED", "FORBIDDEN", "OPERATION_RESULT_UNKNOWN"]) {
      const error = new IdentityClientError(status, code);
      const denied = status === 401 && code === "UNAUTHORIZED";
      const changed = status === 409 && code === "SESSION_CONTEXT_CHANGED";
      assert.equal(isIdentitySessionDenied(error), denied);
      assert.equal(isIdentitySessionContextChanged(error), changed);
      assert.equal(isIdentitySessionContextLost(error), denied || changed);
      if (changed) await assert.rejects(confirmIdentityRevocation(async () => { throw error; }), actual => actual === error);
    }
  }
  for (const value of [null, new Error("SESSION_CONTEXT_CHANGED"), { status: 409, code: "SESSION_CONTEXT_CHANGED" }, { status: 401, code: "UNAUTHORIZED" }]) {
    assert.equal(isIdentitySessionContextLost(value), false);
  }
});

test("Identity permission refusal is exact and never implies session revocation", async () => {
  for (const status of [401,403,409,503]) {
    for (const code of ["FORBIDDEN","UNAUTHORIZED","SESSION_CONTEXT_CHANGED","OWNER_UNAVAILABLE"]) {
      const error = new IdentityClientError(status,code);
      const denied = status===403 && code==="FORBIDDEN";
      assert.equal(isIdentityPermissionDenied(error),denied);
      if (denied) {
        assert.equal(isIdentitySessionDenied(error),false);
        assert.equal(isIdentitySessionContextLost(error),false);
        await assert.rejects(confirmIdentityRevocation(async()=>{throw error}),actual=>actual===error);
      }
    }
  }
  assert.equal(isIdentityPermissionDenied({status:403,code:"FORBIDDEN"}),false);
});

test("native owner execution has one settlement path for both roles and no raw receipt escape", async () => {
  const { createNativeIdentitySession } = await import("./index.ts");
  for (const role of ["customer", "merchant"]) {
    const owner = "http://127.0.0.1:3211", actorId = "fixture-actor";
    const key = role === "customer" ? "bthwani.customer.synthetic-identity.v1" : "bthwani.merchant.synthetic-admission.v1";
    const values = new Map([[key, bearer], [key + ".refresh.v1", rotatedBearer],
      [key + ".binding.v1", JSON.stringify({ origin: owner, actorId, familyId })]]);
    const original = new Map(values);
    const store = { get: async k => values.get(k) ?? null,
      put: async () => assert.fail("settlement must not write"), remove: async () => assert.fail("settlement must not retire") };
    let revoked = false, observations = 0;
    const refusal = new Error("owner refusal");
    const sessionExpiresAt = expires();
    await withFetch(async (_url, options) => {
      assert.equal(options.method, "GET");
      assert.equal(options.headers.Authorization, "Bearer " + bearer);
      observations++;
      return revoked ? response({ error: "UNAUTHORIZED" }, 401) : response({ actorId, role, familyId, sessionExpiresAt });
    }, async () => {
      const native = createNativeIdentitySession(store, owner, role);
      assert.equal("current" in native, false);
      assert.equal("confirmCurrent" in native, false);
      const signal = new AbortController().signal;
      const success = await native.executeOwner(signal, async (credential, actor) => {
        assert.equal(credential, bearer);
        assert.equal(actor, actorId);
        return "owner receipt";
      }, actorId);
      assert.deepEqual(success, { kind: "settled", actorId, expiresAt: Date.parse(sessionExpiresAt), outcome: { ok: true, value: "owner receipt" } });
      assert.equal(observations, 2);
      const rejected = await native.executeOwner(signal, async () => { throw refusal; }, actorId);
      assert.deepEqual(rejected, { kind: "settled", actorId, expiresAt: Date.parse(sessionExpiresAt), outcome: { ok: false, error: refusal } });
      assert.equal(observations, 4);
      const denied = await native.executeOwner(signal, async () => { revoked = true; throw refusal; }, actorId);
      assert.deepEqual(denied, { kind: "settlement-denied" });
      assert.equal(observations, 6);
    });
    assert.deepEqual(values, original);
  }
});

test("Identity exchange retires a regressed clock without confirming a read or command", async t => {
  const { ownerRequest } = await import("./transport.ts");
  const origin = "http://127.0.0.1:3211";
  const credential = Buffer.alloc(32, 9).toString("base64url");
  let now = 100;
  let ownerSignal;
  let cancelled = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    ownerSignal = init.signal;
    now = 90;
    return new Response(new ReadableStream({ cancel() { cancelled++; } }),
      { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
  });
  for (const method of ["GET", "DELETE"]) {
    now = 100;
    const caller = new AbortController();
    await assert.rejects(ownerRequest(origin, "/v1/sessions/current", credential, method, method === "GET" ? 200 : 204, caller.signal),
      { code: method === "GET" ? "OWNER_NETWORK_UNAVAILABLE" : "OPERATION_RESULT_UNKNOWN" });
    assert.equal(ownerSignal.aborted, true);
    assert.equal(caller.signal.aborted, false);
  }
  assert.equal(cancelled, 2);
});

test("acknowledged enrollment with an expired refresh receipt cannot publish or revoke the installed generation", async t => {
  let wall = Date.now(), mono = 100;
  t.mock.method(Date, "now", () => wall);
  t.mock.method(performance, "now", () => mono);
  const next = Buffer.alloc(32, 39).toString("base64url");
  const current = { ...principal(), sessionExpiresAt: new Date(wall + 60_000).toISOString() };
  const calls = [];
  let acknowledged = 0;
  let reads = 0;
  await withFetch(async (url, options) => {
    calls.push(options.method);
    if (new URL(url).pathname === "/v1/sessions/current") return response(++reads === 1 ? current : { ...current, familyId });
    if (options.method === "POST") return response({ familyId, refreshToken: next, refreshExpiresAt: new Date(wall + 500).toISOString() }, 201);
    assert.fail("acknowledged generation was revoked");
  }, () => rejectsAs(() => readPersistentIdentityRole(origin, bearer, null, "customer",
    new AbortController().signal, async () => assert.fail("unexpected rotation"), async () => {
      acknowledged++;
      mono += 501;
      wall -= 10000;
      return true;
    }), 0, "OWNER_RESPONSE_STALE"));
  assert.equal(acknowledged, 1);
  assert.deepEqual(calls, ["GET", "POST", "GET"]);
});

test("browser build destination defaults only when absent and never repairs explicit settings", async () => {
  const { resolveIdentityBrowserOrigin } = await import("./index.ts");
  assert.equal(resolveIdentityBrowserOrigin(undefined), "http://identity.bthwani.localhost:3211");
  for (const configured of ["", "http://identity.bthwani.localhost:4219", "http://foreign.invalid:3219", " http://identity.bthwani.localhost:3211", "http://identity.bthwani.localhost:3211/path"]) {
    assert.equal(resolveIdentityBrowserOrigin(configured), configured);
  }
});

test("all browser credential handoffs require exact installed family and the earliest issued deadline", async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  t.after(() => previous ? Object.defineProperty(globalThis, "location", previous) : Reflect.deleteProperty(globalThis, "location"));
  const locations = {customer:"http://customer.bthwani.localhost:8081",merchant:"http://merchant.bthwani.localhost:8082",captain:"http://captain.bthwani.localhost:8083",operator:"http://localhost:13000"};
  const familyId = "01234567-89ab-4def-8123-456789abcdef";
  const otherFamily = "11234567-89ab-4def-8123-456789abcdef";
  const guest = {enabled:true,session:null,familyId:null,renewalRequired:false};
  let wall = Date.now(), mono = 100;
  t.mock.method(Date,"now",()=>wall);
  t.mock.method(performance,"now",()=>mono);
  for (const role of Object.keys(locations)) {
    Object.defineProperty(globalThis,"location",{configurable:true,value:{origin:locations[role]}});
    for (const action of ["issue","renew"]) {
      for (const result of ["longer","shorter","missing","replacement","foreign","pending","expired","aborted"]) {
        wall = Date.now() + 100000; mono += 100000;
        const client = createBrowserIdentitySession("http://identity.bthwani.localhost:3211",role);
        const original = { ...principal(),role,sessionExpiresAt:new Date(wall+1000).toISOString() };
        const issued = {enabled:true,session:original,familyId,renewalRequired:false};
        const starting = action === "renew" ? {...guest,renewalRequired:true} : guest;
        let installed = {...issued,session:{...original,sessionExpiresAt:new Date(wall+(result==="shorter"?500:60000)).toISOString()}};
        if(result==="missing") installed=guest;
        if(result==="replacement") installed={...installed,familyId:otherFamily};
        if(result==="foreign") installed={...installed,session:{...installed.session,actorId:"foreign"}};
        if(result==="pending") installed={...installed,renewalRequired:true};
        const controller = new AbortController();
        const trace=[];
        let wrote=false;
        const run=()=>action==="renew"?client.renew(controller.signal):role==="operator"?
          client.verifyPasskey({ceremonyId:passkeyTestToken,credential:{id:"id",rawId:"id",type:"public-key",response:{}}},controller.signal):
          client.verify("a".repeat(48),"123456",controller.signal);
        await withFetch(async (_url,init)=>{
          trace.push(init.method);
          if(init.method==="POST"){wrote=true;return response(issued);}
          if(!wrote)return response(starting);
          if(result==="expired"){mono+=1001;wall-=10000;}
          if(result==="aborted")controller.abort();
          return response(installed);
        },async()=>{
          if(result==="longer"||result==="shorter"){
            const value=await run();
            const session=action==="renew"?value.session:value;
            assert.deepEqual(session,{...original,familyId,sessionExpiresAt:result==="shorter"?installed.session.sessionExpiresAt:original.sessionExpiresAt});
          }else await rejectsAs(run,0,"OPERATION_RESULT_UNKNOWN");
        });
        assert.deepEqual(trace,["GET","POST","GET"],role+" "+action+" "+result);
      }
    }
  }
});

test("Identity final exchange handoff never confirms an invalidated receipt or refusal", async t => {
  for (const invalidation of ["elapsed", "rollback", "nonfinite", "cancelled"]) {
    for (const kind of ["read", "denial", "revocation"]) {
      await t.test(invalidation + ":" + kind, async t => {
        let now = 100;
        let transport;
        const caller = new AbortController();
        t.mock.method(performance, "now", () => now);
        const remove = caller.signal.removeEventListener.bind(caller.signal);
        t.mock.method(caller.signal, "removeEventListener", (...args) => {
          remove(...args);
          if (invalidation === "cancelled") caller.abort();
          else now = invalidation === "elapsed" ? 10_100 : invalidation === "rollback" ? 99 : NaN;
        });
        t.mock.method(globalThis, "fetch", async (_input, init) => {
          transport = init.signal;
          if (kind === "revocation") return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
          return kind === "denial" ? response({ error: "UNAUTHORIZED" }, 401) : response(principal());
        });
        const call = kind === "read" ? readVerifiedIdentitySession : revokeVerifiedIdentitySession;
        await rejectsAs(() => call(origin, bearer, caller.signal), 0,
          kind === "read" ? invalidation === "cancelled" ? "OWNER_RESPONSE_STALE" : "OWNER_NETWORK_UNAVAILABLE" : "OPERATION_RESULT_UNKNOWN");
        assert.equal(transport.aborted, true);
        assert.equal(caller.signal.aborted, invalidation === "cancelled");
      });
    }
  }
});

test("persistent handoff settles current owner only after acknowledged credentials", async t => {
  for (const rotated of [false, true]) {
    for (const scenario of ["denied", "unavailable", "foreign", "shorter"]) {
      await t.test((rotated ? "rotation" : "enrollment") + ":" + scenario, async () => {
        const previous = Buffer.alloc(32, 35).toString("base64url");
        const next = Buffer.alloc(32, 39).toString("base64url");
        const current = { ...principal(), ...(rotated ? { familyId } : {}), sessionExpiresAt: new Date(Date.now() + 30_000).toISOString() };
        const shorter = new Date(Date.now() + 5_000).toISOString();
        const acceptedBearer = rotated ? rotatedBearer : bearer;
        let acknowledged = false, mutated = false, commits = 0;
        const trace = [];
        await withFetch(async (url, options) => {
          const path = new URL(url).pathname;
          if (options.method === "DELETE") assert.fail("acknowledged family must not be compensated");
          if (path === "/v1/sessions/current") {
            trace.push(acknowledged ? "final" : "before");
            if (acknowledged) {
              assert.equal(options.headers.Authorization, "Bearer " + acceptedBearer);
              if (scenario === "denied") return response({ error: "UNAUTHORIZED" }, 401);
              if (scenario === "unavailable") return response({ error: "OWNER_UNAVAILABLE" }, 503);
              if (scenario === "foreign") return response({ ...current, familyId, actorId: "foreign" });
              return response({ ...current, familyId, sessionExpiresAt: shorter });
            }
            return response(mutated ? { ...current, familyId } : current);
          }
          mutated = true;
          trace.push("mutation");
          return rotated ? response({ ...admission(), familyId, refreshToken: next, refreshExpiresAt: expires() }) :
            response({ familyId, refreshToken: next, refreshExpiresAt: expires() }, 201);
        }, async () => {
          const run = () => readPersistentIdentityRole(origin, bearer, rotated ? previous : null, "customer",
            new AbortController().signal, async () => { assert.equal(rotated, true); }, async () => {
              commits++; acknowledged = true; trace.push("handoff"); return true;
            }, current.actorId, rotated ? familyId : undefined);
          if (scenario === "shorter") {
            const result = await run();
            assert.equal(result.bearer, acceptedBearer);
            assert.equal(result.session.sessionExpiresAt, shorter);
          } else await assert.rejects(run, { code: scenario === "unavailable" ? "OWNER_UNAVAILABLE" : "OWNER_RESPONSE_STALE" });
        });
        assert.equal(commits, 1);
        assert.equal(trace.at(-1), "final");
        assert.equal(trace.filter(value => value === "mutation").length, 1);
      });
    }
  }
});

test("browser grant issuance never publishes expired or interrupted authority after its final observations", async t => {
  const { browserOwnerOperations } = await import("./generated/identity-operations.ts");
  const ports = { customer: 8081, merchant: 8082, captain: 8083 };
  const familyId = "01234567-89ab-4def-8123-456789abcdef";
  const actorId = "actor-a";
  const grant = Buffer.alloc(68, 9).toString("base64url");
  for (const [operation, { roles }] of Object.entries(browserOwnerOperations)) {
    for (const role of roles) {
      for (const phase of ["receipt", "release"]) {
        for (const offset of [-1, 0, 1, "cancelled", "invalid-clock"]) {
          await t.test([operation, role, phase, offset].join("/"), async t => {
            const prior = Object.getOwnPropertyDescriptor(globalThis, "location");
            Object.defineProperty(globalThis, "location", { configurable: true, value: {
              origin: role === "operator" ? "http://localhost:13000" : "http://" + role + ".bthwani.localhost:" + ports[role],
            } });
            t.after(() => prior ? Object.defineProperty(globalThis, "location", prior) : Reflect.deleteProperty(globalThis, "location"));
            const start = Date.now();
            const controller = new AbortController();
            const session = { actorId, role, sessionExpiresAt: new Date(start + 60000).toISOString() };
            let elapsed = 100, received = false, advanced = false, wallReads = 0, calls = 0;
            function advance() {
              advanced = true;
              if (offset === "cancelled") controller.abort();
              else if (offset === "invalid-clock") elapsed = NaN;
              else elapsed = 1100 + offset;
            }
            t.mock.method(Date, "now", () => {
              if (phase === "receipt" && received && ++wallReads === 2) advance();
              return start;
            });
            t.mock.method(performance, "now", () => elapsed);
            const requestLock = navigator.locks.request.bind(navigator.locks);
            t.mock.method(navigator.locks, "request", async (...args) => {
              const result = await requestLock(...args);
              if (phase === "release" && received) advance();
              return result;
            });
            const client = createBrowserIdentitySession("http://identity.bthwani.localhost:3211", role, { ...session, familyId });
            await withFetch(async (_url, options) => {
              calls++;
              if (options.method === "GET") return response({ enabled: true, session, familyId, renewalRequired: false });
              assert.equal(options.headers["X-Bthwani-Owner-Operation"], operation);
              const reply = response({ grant, expiresAt: new Date(start + 1000).toISOString() });
              received = true;
              return reply;
            }, async () => {
              const call = () => client.authorizeOwner(controller.signal, { actorId, familyId }, operation);
              if (offset === -1) assert.deepEqual(await call(), { grant, expiresAt: start + 1000 });
              else await assert.rejects(call, { code: offset === "cancelled" ? "OWNER_RESPONSE_STALE" : "OWNER_RESPONSE_INVALID" });
            });
            assert.equal(advanced, true);
            assert.equal(calls, 2, "only one family observation and one grant request");
          });
        }
      }
    }
  }
});
