import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

test("draft history remains readable for verified owned offers without a current edit grant", () => {
  const source = readFileSync(new URL("./merchant-private-catalog.tsx", import.meta.url), "utf8");
  assert.match(source, /\{catalogVerified && !visible\.loading \? <>\s*<Pressable accessibilityRole="button"\s*accessibilityLabel=\{[^\n]*\$\{offer\.name\}[^\n]*\}\s*accessibilityState=\{\{ expanded: history\?/u);
  assert.match(source, /\{editingId === offer\.id && offer\.draftEditable \?/u);
});

test("catalog presentation follows parent workspace admission instead of a second platform event owner", () => {
  const source = readFileSync(new URL("./merchant-private-catalog.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(source, /AppState\.addEventListener|window\.addEventListener\("focus"/);
  assert.match(source, /<MerchantStoreView[^>]*access=\{access\}/);
});
