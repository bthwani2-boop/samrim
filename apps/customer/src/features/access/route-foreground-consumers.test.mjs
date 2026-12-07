import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

test("Customer admission, checkout and address renderers delegate platform foreground admission to the canonical owner", () => {
  const paths = [
    "./identity-gate.tsx",
    "../checkout/checkout-review-form.tsx",
    "../stores/favorite-stores.tsx",
    "./use-private-presentation.ts",
    "../wallet/wallet-screen.tsx",
    "../notifications/notifications-screen.tsx",
  ];
  for (const path of paths) {
    const source = readFileSync(new URL(path, import.meta.url), "utf8");
    assert.match(source, /useFocusEffect\(useCallback\(\(\)\s*=>\s*\{?\s*(?:return\s+)?bindRouteForeground\(/, path);
    assert.doesNotMatch(source, /AppState\.addEventListener|document\.addEventListener|window\.addEventListener|AppState\.currentState|document\.hasFocus/, path);
  }
  const addressReview = readFileSync(new URL("../checkout/delivery-address-review.tsx", import.meta.url), "utf8");
  assert.match(addressReview, /usePrivatePresentation\(useCallback\(/);
  assert.doesNotMatch(addressReview, /useFocusEffect|bindRouteForeground|scheduleCustomerEvidenceExpiry|createIdentityExpiryClock|setInterval/);
  const addresses = readFileSync(new URL("../addresses/addresses-screen.tsx", import.meta.url), "utf8");
  assert.match(addresses, /usePrivatePresentation\(useCallback\(/);
  assert.doesNotMatch(addresses, /useFocusEffect|bindRouteForeground|scheduleCustomerEvidenceExpiry|createIdentityExpiryClock|setInterval/);
  const multiStore = readFileSync(new URL("../checkout/multi-store-checkout-screen.tsx", import.meta.url), "utf8");
  assert.match(multiStore, /usePrivatePresentation\(useCallback\(/);
  assert.doesNotMatch(multiStore, /useFocusEffect|bindRouteForeground|scheduleCustomerEvidenceExpiry|createIdentityExpiryClock|newReadLease|setInterval|setTimeout/);
  const sharing = readFileSync(new URL("../stores/store-share-button.tsx", import.meta.url), "utf8");
  assert.match(sharing, /useFocusEffect\(/);
  assert.match(sharing, /bindRouteForeground\(/);
  assert.doesNotMatch(sharing, /AppState\.addEventListener|window\.addEventListener|document\.addEventListener/);
});
