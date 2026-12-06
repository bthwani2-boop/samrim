import assert from "node:assert/strict";
import { test } from "node:test";
import { createIdentityExpiryClock } from "@bthwani/identity";
import { scheduleCustomerEvidenceExpiry } from "./presentation-expiry.ts";

test("presentation expiry occurs once and cannot regain validity after clock rollback", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let wall = 1000, mono = 100, calls = 0;
  t.mock.method(Date, "now", () => wall);
  t.mock.method(performance, "now", () => mono);
  const now = createIdentityExpiryClock();
  const cancel = scheduleCustomerEvidenceExpiry(now, 1500, () => calls++);
  try {
    mono += 600;
    wall = 500;
    t.mock.timers.tick(500);
    assert.equal(calls, 1);
    t.mock.timers.tick(10000);
    assert.equal(calls, 1);
  } finally { cancel(); }
});

test("the platform timer maximum cannot prematurely expire a long owner proof", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let instant = 1000, calls = 0;
  const maximum = 2_147_483_647;
  const cancel = scheduleCustomerEvidenceExpiry(() => instant, instant + maximum + 500, () => calls++);
  try {
    instant += maximum;
    t.mock.timers.tick(maximum);
    assert.equal(calls, 0);
    instant += 499;
    t.mock.timers.tick(499);
    assert.equal(calls, 0);
    instant++;
    t.mock.timers.tick(1);
    assert.equal(calls, 1);
  } finally { cancel(); }
});

test("cancelled and aborted expiry callbacks cannot conceal a replacement view", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let instant = 1000, old = 0, current = 0;
  const retired = new AbortController();
  const abort = scheduleCustomerEvidenceExpiry(() => instant, 1500, () => old++, retired.signal);
  const cancel = scheduleCustomerEvidenceExpiry(() => instant, 1500, () => old++);
  retired.abort();
  cancel();
  const alreadyAborted = scheduleCustomerEvidenceExpiry(() => instant, 1500, () => old++, retired.signal);
  const active = scheduleCustomerEvidenceExpiry(() => instant, 1700, () => current++);
  try {
    instant = 2000;
    t.mock.timers.tick(1000);
    assert.equal(old, 0);
    assert.equal(current, 1);
  } finally { abort(); cancel(); alreadyAborted(); active(); }
});

test("invalid evidence or invalid clock retires presentation on the next timer turn", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  for (const expiry of [NaN, Infinity, -Infinity, 0]) {
    scheduleCustomerEvidenceExpiry(() => 1000, expiry, () => calls++);
  }
  scheduleCustomerEvidenceExpiry(() => Infinity, 1500, () => calls++);
  scheduleCustomerEvidenceExpiry(() => NaN, 1500, () => calls++);
  t.mock.timers.tick(1);
  assert.equal(calls, 6);
});

test("early timer delivery rechecks the original owner deadline instead of extending or concealing", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let instant = 1000, calls = 0;
  const cancel = scheduleCustomerEvidenceExpiry(() => instant, 1500, () => calls++);
  try {
    instant = 1400;
    t.mock.timers.tick(500);
    assert.equal(calls, 0);
    instant = 1500;
    t.mock.timers.tick(100);
    assert.equal(calls, 1);
  } finally { cancel(); }
});
