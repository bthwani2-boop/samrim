import assert from "node:assert/strict";
import { test } from "node:test";
import { parseOperationAttempt, sameOperationGeneration } from "./index.ts";

const pending = { fingerprint: "a".repeat(64), operationId: "123e4567-e89b-42d3-a456-426614174000" };
const settled = { ...pending, settled: true };
const encode = JSON.stringify;

test("retained operation metadata distinguishes empty, pending and settled generations", () => {
  assert.equal(parseOperationAttempt(null), null);
  assert.deepEqual(parseOperationAttempt(encode(pending)), pending);
  assert.deepEqual(parseOperationAttempt(encode(settled)), settled);
  assert.equal(sameOperationGeneration(null, null), true);
  for (const pair of [[null, pending], [pending, null], [pending, settled], [settled, pending]]) {
    assert.equal(sameOperationGeneration(...pair), false);
  }
  for (const record of [pending, settled]) {
    assert.equal(sameOperationGeneration(record, { ...record }), true);
    assert.equal(sameOperationGeneration(record, { ...record, fingerprint: "b".repeat(64) }), false);
    assert.equal(sameOperationGeneration(record, { ...record, operationId: "123e4567-e89b-42d3-a456-426614174001" }), false);
  }
});

test("corrupted or expanded recovery metadata cannot be treated as a new operation", () => {
  const invalid = [
    "", "{", "[]", "null", "{}", encode({ ...pending, storeName: "synthetic private value" }),
    encode({ ...pending, fingerprint: "g".repeat(64) }),
    encode({ ...pending, operationId: "not-a-uuid" }),
    encode({ ...pending, operationId: "123e4567-e89b-12d3-a456-426614174000" }),
    encode({ ...settled, settled: false }), encode({ ...settled, extra: true }),
    encode({ ...settled, fingerprint: "bad" }), encode({ ...settled, operationId: null }),
  ];
  for (const raw of invalid) assert.throws(() => parseOperationAttempt(raw));
});

test("only the original opaque fields and valid generation identity survive restoration", () => {
  for (const raw of [JSON.stringify({ ...pending, settled: null }), JSON.stringify({ ...pending, settled: "true" }),
    JSON.stringify({ ...pending, fingerprint: "A".repeat(64) }), JSON.stringify({ ...pending, fingerprint: "a".repeat(63) }),
    JSON.stringify({ ...pending, operationId: "123e4567-e89b-42d3-7456-426614174000" }),
    JSON.stringify({ fingerprint: pending.fingerprint, settled: true }), JSON.stringify({ operationId: pending.operationId, unrelated: true })]) {
    assert.throws(() => parseOperationAttempt(raw), /recovery metadata/);
  }
  const uppercase = { ...pending, operationId: pending.operationId.toUpperCase() };
  assert.deepEqual(parseOperationAttempt(JSON.stringify(uppercase)), uppercase);
  assert.deepEqual(Object.keys(parseOperationAttempt(JSON.stringify(settled))).sort(), ["fingerprint", "operationId", "settled"]);
});

test("opaque operation restoration rejects ambiguous or non-writer metadata without replacing the generation", () => {
  const fp = pending.fingerprint;
  const operation = pending.operationId;
  for (const raw of [
    '{"fingerprint":"' + fp + '","fingerprint":"' + fp + '","operationId":"' + operation + '"}',
    '{"fingerprint":"' + fp + '","operationId":"123e4567-e89b-42d3-a456-426614174001","operationId":"' + operation + '"}',
    '{"fingerprint":"' + fp + '","operationId":"' + operation + '","settled":false,"settled":true}',
    '{"fingerprint":"' + fp + '","operationId":"' + operation + '","operatio\\u006eId":"' + operation + '"}',
    encode(pending).replace("operationId", "operatio\\u006eId"),
    " " + encode(pending), encode(pending) + "\n", 42, undefined,
  ]) assert.throws(() => parseOperationAttempt(raw), /recovery metadata/);
  // Every historical writer uses JSON.stringify; preserve field order variants,
  // the original UUID spelling, and the opaque identity without migration.
  assert.deepEqual(parseOperationAttempt(encode({ operationId: operation, fingerprint: fp })), pending);
  assert.deepEqual(parseOperationAttempt(encode({ settled: true, operationId: operation, fingerprint: fp })), settled);
});

test("operation generations are detached immutable and reject accessor or hidden identity", () => {
  const parsed = parseOperationAttempt(encode(pending));
  assert.ok(Object.isFrozen(parsed));
  assert.throws(() => { parsed.operationId = "other"; }, TypeError);
  let reads = 0;
  const computed = { ...pending, get operationId() { reads++; return pending.operationId; } };
  assert.equal(sameOperationGeneration(computed, pending), false);
  assert.equal(sameOperationGeneration(pending, computed), false);
  assert.equal(reads, 0);
  assert.equal(sameOperationGeneration(Object.create(pending), pending), false);
  assert.equal(sameOperationGeneration({ ...pending, extra: true }, pending), false);
  assert.equal(sameOperationGeneration({ ...pending, settled: undefined }, pending), false);
});
