import assert from "node:assert/strict";
import { test } from "node:test";

test("all Merchant mutation recovery consumers use the single platform storage owner", async () => {
  const { readFile } = await import("node:fs/promises");
  const paths = [
    "../stores/store-profile.tsx", "../stores/store-availability.tsx",
    "../employees/employees-screen.tsx", "../finance/commercial-agreement-decision.ts",
    "../catalog/merchant-catalog-draft-form.tsx", "../catalog/catalog-import-run.tsx",
    "../onboarding/merchant-store-registration.tsx",
  ];
  for (const path of paths) {
    const source = await readFile(new URL(path, import.meta.url), "utf8");
    assert.match(source, /from ["']@bthwani\/mutation-recovery\/storage["']/,
      path + " must consume the canonical platform storage");
    assert.doesNotMatch(source, /expo-secure-store|localStorage|digestStringAsync|withMutationRecoveryLock/,
      path + " must not own competing persistence or locking");
  }
});
