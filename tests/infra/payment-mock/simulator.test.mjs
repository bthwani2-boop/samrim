import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const funding = "/sandbox/v1/funding/";
const expected = new Map([
  ["cash-in-captain-accepted-01", [200, "wallet-two", "CAPTAIN_BALANCE_FUNDING", "19", "2", "YER", "SUCCEEDED"]],
  ["cash-in-captain-failed-01", [200, "wallet-two", "CAPTAIN_BALANCE_FUNDING", "13", "0", "YER", "FAILED"]],
  ["cash-in-accepted-01", [200, "wallet-two", "CUSTOMER_BALANCE_FUNDING", "17", "3", "YER", "SUCCEEDED"]],
  ["cash-in-delayed-01", [200, "wallet-two", "CUSTOMER_BALANCE_FUNDING", "11", "0", "YER", "SUCCEEDED"]],
  ["cash-in-failed-01", [200, "wallet-two", "CUSTOMER_BALANCE_FUNDING", "11", "0", "YER", "FAILED"]],
  ["cash-in-pending-01", [200, "wallet-two", "CUSTOMER_BALANCE_FUNDING", "11", "0", "YER", "PENDING"]],
  ["cash-in-redirect-01", [302, "wallet-two", "CUSTOMER_BALANCE_FUNDING", "11", "0", "YER", "SUCCEEDED"]],
  ["cash-in-server-error", [503, "wallet-two", "CUSTOMER_BALANCE_FUNDING", "11", "0", "YER", "SUCCEEDED"]],
  ["cash-in-wrong-actor", [200, "wallet-one", "CUSTOMER_BALANCE_FUNDING", "11", "0", "YER", "SUCCEEDED"]],
  ["cash-in-wrong-amount", [200, "wallet-two", "CUSTOMER_BALANCE_FUNDING", "12", "0", "YER", "SUCCEEDED"]],
  ["cash-in-wrong-currency", [200, "wallet-two", "CUSTOMER_BALANCE_FUNDING", "11", "0", "USD", "SUCCEEDED"]],
  ["cash-in-wrong-purpose", [200, "wallet-two", "CAPTAIN_BALANCE_FUNDING", "11", "0", "YER", "SUCCEEDED"]],
]);

function allMappings() {
  const directory = path.join(root, "mappings");
  return readdirSync(directory)
    .filter(name => name.endsWith(".json"))
    .map(file => JSON.parse(readFileSync(path.join(directory, file), "utf8")));
}

test("synthetic payment mappings are exactly the admitted evidence fixtures", () => {
  const mappings = allMappings().filter(mapping => mapping.request.url.startsWith(funding));
  assert.equal(mappings.length, expected.size);
  const remaining = new Set(expected.keys());
  const names = new Set();
  for (const mapping of mappings) {
    const reference = mapping.response.jsonBody.reference;
    assert.ok(remaining.delete(reference), "unexpected or duplicate fixture: " + reference);
    assert.ok(!names.has(mapping.name), "duplicate mapping name");
    names.add(mapping.name);
    assert.deepEqual(mapping.request, { method: "GET", url: funding + reference });
    assert.equal(mapping.priority, 5);
    const [status, actorId, purpose, amountYer, feeYer, currency, state] = expected.get(reference);
    const headers = { "Content-Type": "application/json", "Cache-Control": "no-store" };
    if (status === 302) headers.Location = "http://example.invalid/never-follow";
    assert.deepEqual(mapping.response, {
      status,
      headers,
      jsonBody: { reference, actorId, purpose, amountYer, feeYer, currency, status: state },
      ...(reference === "cash-in-delayed-01" ? { fixedDelayMilliseconds: 2500 } : {}),
    });
  }
  assert.equal(remaining.size, 0);
});

test("only the explicitly confirmed evidence matches the synthetic Customer inquiry", () => {
  const valid = allMappings().filter(({ request, response }) => {
    const evidence = response.jsonBody;
    if (!request.url.startsWith(funding)) return false;
    return response.status === 200 &&
      !response.fixedDelayMilliseconds &&
      evidence.status === "SUCCEEDED" &&
      evidence.currency === "YER" &&
      evidence.actorId === "wallet-two" &&
      evidence.purpose === "CUSTOMER_BALANCE_FUNDING" &&
      evidence.amountYer === "17" &&
      request.url === funding + evidence.reference;
  });
  assert.deepEqual(valid.map(({ response }) => response.jsonBody.reference), ["cash-in-accepted-01"]);
});

test("manual transfer, external refund and statement evidence fixtures are available only by GET", () => {
  const mappings = allMappings().filter(mapping => !mapping.request.url.startsWith(funding));
  const receipts = mappings.filter(mapping => mapping.request.url.startsWith("/sandbox/v1/evidence/receipts/"));
  const statements = mappings.filter(mapping => mapping.request.url.startsWith("/sandbox/v1/evidence/statements/"));
  assert.equal(receipts.length, 8);
  assert.equal(statements.length, 3);
  assert.equal(mappings.length, receipts.length + statements.length);
  for (const mapping of mappings) {
    assert.equal(mapping.request.method, "GET");
    assert.equal(mapping.priority, 5);
    assert.equal(mapping.response.status, 200);
    assert.equal(mapping.response.headers["Cache-Control"], "no-store");
  }
  const results = receipts.map(({ response }) => [response.jsonBody.operation, response.jsonBody.status].join(":")).sort();
  assert.deepEqual(results, [
    "CAPTAIN_PAYOUT:SUCCEEDED", "CUSTOMER_REFUND:FAILED", "CUSTOMER_REFUND:PENDING",
    "CUSTOMER_REFUND:SUCCEEDED", "CUSTOMER_WITHDRAWAL:SUCCEEDED",
    "MERCHANT_PAYOUT:FAILED", "MERCHANT_PAYOUT:PENDING", "MERCHANT_PAYOUT:SUCCEEDED",
  ]);
  const successful = receipts.filter(({ response }) => response.jsonBody.status === "SUCCEEDED");
  const fields = ["reference", "operationId", "beneficiaryId", "destinationId", "amountYer", "currency", "feeYer"];
  const lines = [fields.join(","), ...successful.map(({ response }) =>
    fields.map(field => response.jsonBody[field]).join(",")).sort()];
  const batch = name => statements.find(mapping => mapping.request.url.endsWith("/" + name)).response;
  const matching = batch("statement-matched-01");
  assert.equal(matching.headers["Content-Type"], "text/csv");
  assert.deepEqual(matching.body.trimEnd().split("\n").sort(), lines.sort());
  const mismatched = batch("statement-mismatch-01").body.trimEnd().split("\n");
  assert.equal(mismatched.length, 2);
  assert.ok(!lines.includes(mismatched[1]));
  const duplicate = batch("statement-duplicate-01").body.trimEnd().split("\n");
  assert.equal(duplicate.length, 3);
  assert.equal(duplicate[1], duplicate[2]);
  assert.ok(lines.includes(duplicate[1]));
});
test("Captain funding evidence has distinct successful and failed references", () => {
  const cases = allMappings().filter(({ request }) => request.url.startsWith(funding + "cash-in-captain-"));
  assert.deepEqual(cases.map(({ response }) => response.jsonBody).sort((a, b) => a.reference.localeCompare(b.reference)), [
    { reference: "cash-in-captain-accepted-01", actorId: "wallet-two", purpose: "CAPTAIN_BALANCE_FUNDING", amountYer: "19", feeYer: "2", currency: "YER", status: "SUCCEEDED" },
    { reference: "cash-in-captain-failed-01", actorId: "wallet-two", purpose: "CAPTAIN_BALANCE_FUNDING", amountYer: "13", feeYer: "0", currency: "YER", status: "FAILED" },
  ]);
});
