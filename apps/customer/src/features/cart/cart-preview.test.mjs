import assert from "node:assert/strict";
import { test } from "node:test";
import { matchCartMerchandiseLines, previewLineSubtotalYer, summarizeCartPreview } from "./cart-preview.ts";

test("cart preview preserves exact YER integer multiplication and addition", () => {
  const first = { previewUnitYer: "9007199254740993", quantity: 2147483647, previewAvailable: true };
  const second = { previewUnitYer: "150", quantity: 2, previewAvailable: true };
  const exact = 9007199254740993n * 2147483647n;
  assert.equal(previewLineSubtotalYer(first), exact);
  assert.deepEqual(summarizeCartPreview([first, second]), {
    availableSubtotalYer: exact + 300n,
    unavailableLines: 0,
  });
});

test("cart preview excludes unavailable offers and preserves their count", () => {
  const available = { previewUnitYer: "1200", quantity: 2, previewAvailable: true };
  const unavailable = { previewUnitYer: "990000", quantity: 1, previewAvailable: false };
  const alsoUnavailable = { previewUnitYer: "1", quantity: 2, previewAvailable: false };
  assert.deepEqual(summarizeCartPreview([unavailable, available, alsoUnavailable]), {
    availableSubtotalYer: 2400n,
    unavailableLines: 2,
  });
  assert.deepEqual(summarizeCartPreview([unavailable]), {
    availableSubtotalYer: 0n,
    unavailableLines: 1,
  });
  assert.deepEqual(summarizeCartPreview([]), {
    availableSubtotalYer: 0n,
    unavailableLines: 0,
  });
});

test("checkout matches owner prices by offer regardless of order and preserves an exact changed price", () => {
  const firstIdentity = { offerId: "a", variantId: "one", quantity: 1 };
  const secondIdentity = { offerId: "b", variantId: "two", quantity: 2 };
  const first = { ...firstIdentity, previewUnitYer: "100" };
  const second = { ...secondIdentity, previewUnitYer: "150" };
  const cart = { actorId: "customer", storeId: "shop", version: 3, lines: [first, second] };
  const priced = { ...firstIdentity, unitYer: "9007199254740993", lineTotalYer: "9007199254740993" };
  const other = { ...secondIdentity, unitYer: "150", lineTotalYer: "300" };
  const estimate = { actorId: cart.actorId, storeId: cart.storeId, cartVersion: cart.version, checkoutReady: false, lines: [other, priced] };

  const lines = matchCartMerchandiseLines(cart, estimate);
  assert.equal(lines.get("a"), priced);
  assert.equal(lines.get("b"), other);
  for (const mismatch of [
    { actorId: "another-customer" },
    { storeId: "other-store" },
    { cartVersion: 4 },
    { checkoutReady: true },
    { lines: [priced] },
    { lines: [priced, priced] },
    { lines: [other, { ...priced, offerId: "unrelated" }] },
    { lines: [other, { ...priced, variantId: "replaced" }] },
    { lines: [other, { ...priced, quantity: 2 }] },
  ]) {
    assert.equal(matchCartMerchandiseLines(cart, { ...estimate, ...mismatch }), null);
  }
  assert.equal(matchCartMerchandiseLines({ ...cart, lines: [first, first] }, estimate), null);
});
