import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { validAssertion, validInitialOperatorPayload } from "../../services/identity/clients/index.ts";
import { operatorInvocation, withOperatorHost } from "../../tools/dev/verify-operator-http.mjs";

const proof = Buffer.alloc(32, 10).toString("base64url");
const ceremonyId = Buffer.alloc(32, 11).toString("base64url");
const credential = { type: "public-key", id: "synthetic", rawId: "synthetic", response: {} };

// Synthetic values only: the owner fixture tests HTTP outcomes, not WebAuthn proofs.
const cases = [
  ["options", null, "authentication/options", 200, false],
  ["authentication", { ceremonyId, credential }, "authentication", 200, true],
];
const retiredEnrollment = [
  ["bootstrap/options", { proof }, "bootstrap/options", 200, true],
  ["bootstrap", { proof, ceremonyId, credential }, "bootstrap", 201, true],
  ["recovery/options", { proof }, "recovery/options", 200, true],
  ["recovery", { proof, ceremonyId, credential }, "recovery", 200, true],
];

function noncanonicalAlias(value) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const last = alphabet.indexOf(value.at(-1));
  assert.ok(last >= 0 && last % 4 === 0);
  const alias = value.slice(0, -1) + alphabet[last + 1];
  assert.deepEqual(Buffer.from(alias, "base64url"), Buffer.from(value, "base64url"));
  assert.notEqual(alias, value);
  return alias;
}

test("Passkey synthetic fixtures satisfy actual request admission; same-byte aliases do not", () => {
  assert.notEqual(proof, ceremonyId);
  for (const [route, body] of [...cases, ...retiredEnrollment]) {
    if (!body) continue;
    const admit = route === "authentication" ? validAssertion : value => validInitialOperatorPayload(value, !route.endsWith("/options"));
    assert.equal(admit(body), true, route);
    for (const member of ["proof", "ceremonyId"].filter(key => Object.hasOwn(body, key))) {
      assert.equal(admit({ ...body, [member]: noncanonicalAlias(body[member]) }), false, route + " " + member);
    }
  }
});

test("Passkey BFF preserves authoritative Identity rejection, never sets cookies and fails closed on unknown receipts", {
  timeout: 60000,
}, async t => {
  const { app, nextCli, mode, env } = operatorInvocation([]);
  const origin = "http://localhost:13000";
  const calls = [];
  let ownerStatus = 400;
  const owner = createServer(async (req, res) => {
    for await (const _ of req) { /* discard synthetic request */ }
    calls.push({ method: req.method, path: req.url });
    res.writeHead(ownerStatus, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ code: "fixture-private-details-must-not-leak" }));
  });
  await new Promise((resolve, reject) => {
    owner.once("error", reject);
    owner.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise((resolve, reject) => {
    owner.close(error => error ? reject(error) : resolve());
    owner.closeAllConnections();
  }));
  await withOperatorHost(process.execPath, [nextCli, mode, "-H", "127.0.0.1", "-p", "13000"], {
    cwd: app, readinessPath: "/workspace", env: { ...env,
      BTHWANI_ISOLATED_TEST_MODE: "true",
      OPERATOR_ENABLE_ISOLATED_PASSKEY_BFF: "true",
      OPERATOR_ENABLE_ISOLATED_ROOT_BOOTSTRAP_BFF: "true",
      OPERATOR_ENABLE_ISOLATED_PASSKEY_RECOVERY_BFF: "true",
      OPERATOR_PASSKEY_BROWSER_ORIGIN: origin,
      OPERATOR_PASSKEY_IDENTITY_ORIGIN: "http://127.0.0.1:" + owner.address().port,
    },
  }, "http://127.0.0.1:13000", async () => {
    const actual = [];
    const expected = [];
    for (const [route, body, upstream, success, unauthorized] of cases) {
      if (body) {
        // Construct an intentionally invalid wire document from explicit
        // serialized members. A duplicate is not a string-escaping operation.
        const members = Object.entries(body);
        const first = members[0][0];
        const duplicate = [[first, "forged"], ...members];
        const raw = "{" + duplicate.map(([key, value]) =>
          JSON.stringify(key) + ":" + JSON.stringify(value)).join(",") + "}";
        // The fixture must really carry the conflicting member and must
        // otherwise decode to the original command under permissive JSON.
        assert.equal(duplicate.filter(([key]) => key === first).length, 2);
        assert.deepEqual(JSON.parse(raw), body);
        const before = calls.length;
        const reply = await fetch(origin + "/api/auth/passkey/" + route, {
          method: "POST", headers: { origin, "Content-Type": "application/json" },
          body: raw, signal: AbortSignal.timeout(7000),
        });
        assert.equal(reply.status, 400, route + " duplicate member");
        assert.deepEqual(await reply.json(), { code: "INVALID_REQUEST" });
        assert.equal(calls.length, before, route + " duplicate member must not reach Identity");
        assert.equal(reply.headers.get("set-cookie"), null);
        for (const member of ["proof", "ceremonyId"].filter(key => Object.hasOwn(body, key))) {
          const alias = noncanonicalAlias(body[member]);
          const count = calls.length;
          const refused = await fetch(origin + "/api/auth/passkey/" + route, {
            method: "POST", headers: { origin, "Content-Type": "application/json" },
            body: JSON.stringify({ ...body, [member]: alias }), signal: AbortSignal.timeout(7000),
          });
          assert.equal(refused.status, 400, route + " noncanonical " + member);
          assert.deepEqual(await refused.json(), { code: "INVALID_REQUEST" });
          assert.equal(calls.length, count, route + " alias must not reach Identity");
          assert.equal(refused.headers.get("set-cookie"), null);
        }
      }
      for (const [status, wantStatus, wantCode] of [
        [400, 400, "INVALID_REQUEST"],
        [401, unauthorized ? 401 : 503, unauthorized ? "UNAUTHORIZED" : "OWNER_UNAVAILABLE"],
        [503, 503, "OWNER_UNAVAILABLE"],
        [418, 503, "OWNER_UNAVAILABLE"],
        [success, 503, "OWNER_UNAVAILABLE"],
      ]) {
        ownerStatus = status;
        const before = calls.length;
        const reply = await fetch(origin + "/api/auth/passkey/" + route, {
          method: "POST", headers: { origin, ...(body ? { "Content-Type": "application/json" } : {}) },
          ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(7000),
        });
        const payload = await reply.json();
        assert.equal(calls.length, before + 1, route + " must call owner exactly once");
        assert.deepEqual(calls.at(-1), { method: "POST", path: "/v1/operators/passkey/" + upstream });
        assert.equal(reply.headers.get("set-cookie"), null);
        assert.match(reply.headers.get("cache-control") ?? "", /no-store/);
        actual.push([route, status, reply.status, payload]);
        expected.push([route, status, wantStatus, { code: wantCode }]);
      }
    }
    assert.deepEqual(actual, expected);
    // Enrollment moved to the Identity browser contract. The existing
    // owner HTTP and SDK suites now prove its wire admission and receipts.
    for (const [route, body] of retiredEnrollment) {
      const before = calls.length;
      const reply = await fetch(origin + "/api/auth/passkey/" + route, {
        method: "POST", headers: { origin, "Content-Type": "application/json" },
        body: JSON.stringify(body), redirect: "manual", signal: AbortSignal.timeout(7000),
      });
      assert.equal(reply.status, 404, route + " retired");
      assert.equal(reply.headers.get("set-cookie"), null);
      assert.equal(calls.length, before, route + " must not relay");
      await reply.body?.cancel();
    }
  });
});
