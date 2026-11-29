import assert from "node:assert/strict";
import { test } from "node:test";
import { previewLineSubtotalYer, summarizeCartPreview } from "./cart-preview.ts";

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
