import assert from "node:assert/strict";
import { test } from "node:test";
import { describeStoreOrderability } from "./orderability.ts";

const cases = [
  ["PAUSED", "المتجر متوقف مؤقتًا"],
  ["CLOSED_BY_SCHEDULE", "المتجر مغلق بحسب الدوام"],
  ["OPERATIONALLY_UNAVAILABLE", "الطلب غير متاح تشغيليًا"],
  ["OPEN_FOR_ORDERS", "المتجر ضمن ساعات العمل"],
  ["UNKNOWN_FROM_OWNER", "الطلب غير متاح تشغيليًا"],
];

for (const [orderabilityStatus, headline] of cases) {
  test(`Store presentation preserves owner status ${orderabilityStatus} without admitting checkout`, () => {
    const result = describeStoreOrderability({ orderabilityStatus, orderingAvailable: false });
    assert.equal(result.headline, headline);
    assert.match(result.detail, /لا يمكن إتمام طلب/);
    assert.doesNotMatch(`${result.headline} ${result.detail}`, /يمكنك إتمام طلب|يستقبل الطلبات الآن/);
  });
}

test("contradictory or missing ordering evidence fails closed regardless of status", () => {
  for (const [orderabilityStatus] of cases) {
    for (const orderingAvailable of [true, undefined, null]) {
      const result = describeStoreOrderability({ orderabilityStatus, orderingAvailable });
      assert.equal(result.headline, "الطلب غير متاح تشغيليًا");
      assert.match(result.detail, /لا يمكن إتمام طلب/);
    }
  }
});
