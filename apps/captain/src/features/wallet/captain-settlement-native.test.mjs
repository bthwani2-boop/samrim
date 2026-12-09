import assert from "node:assert/strict";
import { test } from "node:test";
import { createNativeCaptainSettlementTransport } from "./captain-settlement-native.ts";

const nativeSession = () => ({ actorId: "captain-a", role: "captain", sessionExpiresAt: new Date(Date.now() + 60000).toISOString() });
const standing = { actorId: "captain-a", version: 3, status: "APPROVED" };

test("native captain settlement transport rejects missing WLT origin before credential access", async () => {
  let calls = 0;
  const withOwner = async () => { calls++; throw new Error("must not enter"); };
  const transport = createNativeCaptainSettlementTransport(nativeSession(), undefined, undefined, withOwner);
  await assert.rejects(transport.read(standing, AbortSignal.timeout(1000)), { status: 503 });
  await assert.rejects(
    transport.submitIntake(standing, { operationId: "cap-intake-0001", requestedAmountYer: "5000" }, AbortSignal.timeout(1000)),
    { status: 503 },
  );
  assert.equal(calls, 0);
});

test("native captain settlement transport reads destination + intake and submits intake command", async (t) => {
  const wltOrigin = "http://127.0.0.1:3213";
  const credential = Buffer.alloc(32, 7).toString("base64url");
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path === "/v1/captains/me/settlement-destination" && init.method === "GET") {
      return Response.json({ actorId: "captain-a", beneficiaryRole: "captain", destination: null }, { headers: { "Cache-Control": "no-store" } });
    }
    if (path === "/v1/captains/me/settlement-intake" && init.method === "GET") {
      return Response.json({ actorId: "captain-a", intake: null }, { headers: { "Cache-Control": "no-store" } });
    }
    if (path === "/v1/captains/me/settlement-intake" && init.method === "POST") {
      return Response.json(
        { actorId: "captain-a", intakeId: "cap-intake-0001", operationId: "cap-intake-0001", requestedAmountYer: "5000", currency: "YER", state: "RECORDED" },
        { headers: { "Cache-Control": "no-store" } },
      );
    }
    throw new Error(`unexpected ${init.method} ${path}`);
  });
  const withOwner = async (lifetime, _expected, _initiating, _family, _mutation, run) => ({
    value: await run("http://127.0.0.1:3212", credential, "captain-a", lifetime),
    expiresAt: Date.now() + 60_000,
  });
  const transport = createNativeCaptainSettlementTransport(nativeSession(), undefined, wltOrigin, withOwner);
  const snap = await transport.read(standing, AbortSignal.timeout(1000));
  assert.equal(snap.destination.destination, null);
  assert.equal(snap.intake.intake, null);
  const receipt = await transport.submitIntake(standing, { operationId: "cap-intake-0001", requestedAmountYer: "5000" }, AbortSignal.timeout(1000));
  assert.equal(receipt.state, "RECORDED");
  assert.equal(receipt.requestedAmountYer, "5000");
});
