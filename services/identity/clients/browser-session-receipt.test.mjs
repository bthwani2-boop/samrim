import assert from "node:assert/strict";
import { test } from "node:test";
import { parseBrowserIdentitySession } from "./index.ts";
import { captureIdentityFamilyContext } from "./persistent-sessions.ts";

test("browser session receipt and family constraint admit one exact detached Identity representation", () => {
  const familyId = "11111111-1111-4111-a111-111111111111";
  const receipt = { actorId: "merchant-a", role: "merchant", familyId, sessionExpiresAt: new Date(Date.now() + 60_000).toISOString() };
  const parsed = parseBrowserIdentitySession(receipt);
  assert.deepEqual(parsed, receipt);
  assert.ok(Object.isFrozen(parsed));
  receipt.actorId = "successor";
  assert.equal(parsed.actorId, "merchant-a");
  for (const invalid of [familyId + "\n", familyId + "\r", familyId.toUpperCase(), "", null, 42]) {
    const value = { ...parsed, familyId: invalid };
    assert.throws(() => parseBrowserIdentitySession(value), { code: "OWNER_RESPONSE_INVALID" });
    assert.throws(() => captureIdentityFamilyContext(value, "merchant"), { code: "INVALID_REQUEST" });
    assert.throws(() => captureIdentityFamilyContext(value), { code: "INVALID_REQUEST" });
  }
  assert.throws(() => parseBrowserIdentitySession({ ...parsed, familyId: undefined }), { code: "OWNER_RESPONSE_INVALID" });
  assert.throws(() => captureIdentityFamilyContext({ ...parsed, familyId: undefined }, "merchant"), { code: "INVALID_REQUEST" });
  let invoked = 0;
  const accessor = { ...parsed, get familyId() { invoked++; return familyId; } };
  for (const value of [accessor, Object.create(parsed), { ...parsed, unexpected: true },
    { ...parsed, role: "invalid" }, { ...parsed, actorId: " " },
    { ...parsed, sessionExpiresAt: "2026-02-30T00:00:00Z" }]) {
    assert.throws(() => parseBrowserIdentitySession(value), { code: "OWNER_RESPONSE_INVALID" });
  }
  assert.equal(invoked, 0);
});
