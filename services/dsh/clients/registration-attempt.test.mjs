import assert from "node:assert/strict";
import { test } from "node:test";
import { parseRegistrationAttempt, sameRegistrationGeneration } from "./index.ts";

const pending = { fingerprint: "a".repeat(64), operationId: "123e4567-e89b-42d3-a456-426614174000" };
const settled = { ...pending, settled: true };
const encode = JSON.stringify;

test("retained registration metadata distinguishes empty, pending and settled generations", () => {
  assert.equal(parseRegistrationAttempt(null), null);
  assert.deepEqual(parseRegistrationAttempt(encode(pending)), pending);
  assert.deepEqual(parseRegistrationAttempt(encode(settled)), settled);
  assert.equal(sameRegistrationGeneration(null, null), true);
  for (const pair of [[null, pending], [pending, null], [pending, settled], [settled, pending]]) {
    assert.equal(sameRegistrationGeneration(...pair), false);
  }
  for (const record of [pending, settled]) {
    assert.equal(sameRegistrationGeneration(record, { ...record }), true);
    assert.equal(sameRegistrationGeneration(record, { ...record, fingerprint: "b".repeat(64) }), false);
    assert.equal(sameRegistrationGeneration(record, { ...record, operationId: "123e4567-e89b-42d3-a456-426614174001" }), false);
  }
});

test("corrupted or expanded recovery metadata cannot be treated as a new registration", () => {
  const invalid = [
    "", "{", "[]", "null", "{}", encode({ ...pending, storeName: "synthetic private value" }),
    encode({ ...pending, fingerprint: "g".repeat(64) }),
    encode({ ...pending, operationId: "not-a-uuid" }),
    encode({ ...pending, operationId: "123e4567-e89b-12d3-a456-426614174000" }),
    encode({ ...settled, settled: false }), encode({ ...settled, extra: true }),
    encode({ ...settled, fingerprint: "bad" }), encode({ ...settled, operationId: null }),
  ];
  for (const raw of invalid) assert.throws(() => parseRegistrationAttempt(raw));
});

test("only the original opaque fields and valid generation identity survive restoration", () => {
  for (const raw of [JSON.stringify({ ...pending, settled: null }), JSON.stringify({ ...pending, settled: "true" }),
    JSON.stringify({ ...pending, fingerprint: "A".repeat(64) }), JSON.stringify({ ...pending, fingerprint: "a".repeat(63) }),
    JSON.stringify({ ...pending, operationId: "123e4567-e89b-42d3-7456-426614174000" }),
    JSON.stringify({ fingerprint: pending.fingerprint, settled: true }), JSON.stringify({ operationId: pending.operationId, unrelated: true })]) {
    assert.throws(() => parseRegistrationAttempt(raw), /recovery metadata/);
  }
  const uppercase = { ...pending, operationId: pending.operationId.toUpperCase() };
  assert.deepEqual(parseRegistrationAttempt(JSON.stringify(uppercase)), uppercase);
  assert.deepEqual(Object.keys(parseRegistrationAttempt(JSON.stringify(settled))).sort(), ["fingerprint", "operationId", "settled"]);
});

test("opaque registration restoration rejects ambiguous or non-writer metadata without replacing the generation", () => {
  const fp = pending.fingerprint;
  const operation = pending.operationId;
  for (const raw of [
    '{"fingerprint":"' + fp + '","fingerprint":"' + fp + '","operationId":"' + operation + '"}',
    '{"fingerprint":"' + fp + '","operationId":"123e4567-e89b-42d3-a456-426614174001","operationId":"' + operation + '"}',
    '{"fingerprint":"' + fp + '","operationId":"' + operation + '","settled":false,"settled":true}',
    '{"fingerprint":"' + fp + '","operationId":"' + operation + '","operatio\\u006eId":"' + operation + '"}',
    encode(pending).replace("operationId", "operatio\\u006eId"),
    " " + encode(pending), encode(pending) + "\n", 42, undefined,
  ]) assert.throws(() => parseRegistrationAttempt(raw), /recovery metadata/);
  // Every historical writer uses JSON.stringify; preserve field order variants,
  // the original UUID spelling, and the opaque identity without migration.
  assert.deepEqual(parseRegistrationAttempt(encode({ operationId: operation, fingerprint: fp })), pending);
  assert.deepEqual(parseRegistrationAttempt(encode({ settled: true, operationId: operation, fingerprint: fp })), settled);
});

test("registration generations are detached immutable and reject accessor or hidden identity", () => {
  const parsed = parseRegistrationAttempt(encode(pending));
  assert.ok(Object.isFrozen(parsed));
  assert.throws(() => { parsed.operationId = "other"; }, TypeError);
  let reads = 0;
  const computed = { ...pending, get operationId() { reads++; return pending.operationId; } };
  assert.equal(sameRegistrationGeneration(computed, pending), false);
  assert.equal(sameRegistrationGeneration(pending, computed), false);
  assert.equal(reads, 0);
  assert.equal(sameRegistrationGeneration(Object.create(pending), pending), false);
  assert.equal(sameRegistrationGeneration({ ...pending, extra: true }, pending), false);
  assert.equal(sameRegistrationGeneration({ ...pending, settled: undefined }, pending), false);
});
