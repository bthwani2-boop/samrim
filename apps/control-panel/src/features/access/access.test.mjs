import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { identityOperatorPermissions } from "@bthwani/identity";
import {
  findWorkspaceEntry, workspaceGroupLabels, workspaceRegistry, workspaceSubsections,
} from "../navigation/workspace-registry.ts";
import {
  canEnterOperatorWorkspace, canShowNavigation, isOperatorPermission, operatorPermissionLabels,
  operatorPermissions, visibleWorkspaceEntries,
} from "../session/operator-permissions.ts";

// Independent expected projection; the actual server authorization is separate.
const routesByGrant = {
  operations: ["/operations", "/captains"],
  merchant: ["/merchants"],
  catalog: ["/catalog"],
  marketing: ["/marketing", "/studio"],
  finance: ["/finance"],
  hr: ["/hr"],
  platform_policies: ["/policies"],
};
const grants = Object.keys(routesByGrant);
const deniedRoutes = ["/customers", "/notifications", "/unknown", "/operations-other", "/"];

test("permission names and labels project the Identity owner without invented grants", () => {
  assert.equal(operatorPermissions, identityOperatorPermissions);
  assert.deepEqual([...operatorPermissions], grants);
  assert.deepEqual(Object.keys(operatorPermissionLabels), grants);
  for (const grant of grants) {
    assert.equal(isOperatorPermission(grant), true);
    assert.ok(operatorPermissionLabels[grant].trim());
  }
  for (const value of [null, undefined, 42, {}, "", "admin", "Operations", "hr "]) {
    assert.equal(isOperatorPermission(value), false);
  }
});

test("all 256 grant and original-Operator combinations project exactly the permitted destinations", () => {
  for (let mask = 0; mask < 2 ** grants.length; mask += 1) {
    const current = grants.filter((_, index) => (mask & (1 << index)) !== 0);
    for (const original of [false, true]) {
      const expected = new Set(current.flatMap(grant => routesByGrant[grant]));
      if (current.length) expected.add("/workspace");
      if (original) expected.add("/access");
      const visible = visibleWorkspaceEntries(current, original).map(entry => entry.href);
      assert.equal(visible.length, expected.size);
      assert.deepEqual(new Set(visible), expected);
      for (const entry of workspaceRegistry) {
        assert.equal(canEnterOperatorWorkspace(current, entry.href, original), expected.has(entry.href), entry.href);
        assert.equal(canEnterOperatorWorkspace(current, `${entry.href}/detail`, original), expected.has(entry.href), entry.href);
      }
      for (const path of deniedRoutes) {
        assert.equal(canEnterOperatorWorkspace(current, path, original), false, path);
      }
    }
  }
});

test("unverified navigation and unrelated permissions never admit scoped destinations", () => {
  for (const permission of [...grants, null]) {
    assert.equal(canShowNavigation(false, grants, permission), false);
    assert.equal(canShowNavigation(true, [], permission), false);
    for (const granted of grants) {
      assert.equal(canShowNavigation(true, [granted], permission), granted === permission);
    }
  }
  assert.equal(canEnterOperatorWorkspace(grants, "/access"), false);
  assert.equal(canEnterOperatorWorkspace([], "/access/operators/one", true), true);
  assert.equal(canEnterOperatorWorkspace([], "/workspace", true), false);
});

test("registry matches independent grant projection and route boundaries", () => {
  assert.equal(new Set(workspaceRegistry.map(entry => entry.href)).size, workspaceRegistry.length);
  for (const [permission, routes] of Object.entries(routesByGrant)) {
    for (const route of routes) {
      const entry = findWorkspaceEntry(route);
      assert.equal(entry?.permission, permission);
      assert.equal(findWorkspaceEntry(`${route}/detail/?query=value#anchor`), entry);
      assert.equal(findWorkspaceEntry(`${route}-other`), null);
      assert.ok(workspaceGroupLabels[entry.group]);
    }
  }
  for (const path of ["", "/", "/unknown", "/operations-other"]) assert.equal(findWorkspaceEntry(path), null);
  assert.deepEqual(visibleWorkspaceEntries(["marketing"]).map(entry => entry.href), ["/workspace", "/marketing", "/studio"]);
  assert.deepEqual(visibleWorkspaceEntries(["operations"]).map(entry => entry.href), ["/workspace", "/operations", "/captains"]);
});

test("each subsection has an existing page and inherits its canonical parent permission", () => {
  assert.equal(new Set(workspaceSubsections.map(section => section.href)).size, workspaceSubsections.length);
  for (const section of workspaceSubsections) {
    const parent = workspaceRegistry.find(entry => entry.href === section.parent);
    assert.ok(parent?.permission, section.parent);
    assert.ok(section.href.startsWith(`${section.parent}/`));
    assert.equal(findWorkspaceEntry(section.href), parent);
    assert.equal(canEnterOperatorWorkspace([], section.href), false);
    for (const grant of grants) assert.equal(canEnterOperatorWorkspace([grant], section.href), grant === parent.permission);
    assert.ok(existsSync(new URL(`../../../app/(workspace)${section.href}/page.tsx`, import.meta.url)), section.href);
  }
});

test("canonical merchant and store labels remain without changing grants", () => {
  assert.equal(findWorkspaceEntry("/merchants")?.label, "التجار والمتاجر");
  assert.equal(findWorkspaceEntry("/merchants")?.permission, "merchant");
  assert.deepEqual(workspaceSubsections.filter(entry => entry.parent === "/merchants").slice(0, 2).map(entry => entry.label), [
    "مراجعة المتاجر غير المنشورة", "إضافة تاجر",
  ]);
  for (const [relative, label] of [
    ["app/(workspace)/merchants/page.tsx", "إدارة التجار والمتاجر"],
    ["src/features/stores/stores-workspace.tsx", "التجار والمتاجر"],
    ["app/(workspace)/finance/merchant-store-commissions/page.tsx", "عمولات المتاجر"],
    ["app/(workspace)/finance/merchant-commission-receivables/page.tsx", "ذمم عمولات التجار"],
    ["app/(workspace)/merchants/public-stores/page.tsx", "صلاحية إدارة التجار"],
    ["app/(workspace)/merchants/public-stores/[storeId]/page.tsx", "صلاحية إدارة التجار"],
  ]) {
    const source = readFileSync(new URL(`../../../${relative}`, import.meta.url), "utf8");
    assert.ok(source.includes(label), relative);
    assert.doesNotMatch(source, /الشركاء|شريك/, relative);
  }
});

test("finance entry exposes the admitted agreement workflow instead of an unavailable placeholder", () => {
  const source = readFileSync(new URL("../../../app/(workspace)/finance/page.tsx", import.meta.url), "utf8");
  assert.match(source, /action="\/finance\/merchant-store-commissions"/);
  assert.match(source, /name="storeId"/);
  assert.match(source, /method="get"/);
  assert.equal(canEnterOperatorWorkspace(["finance"], "/finance/merchant-store-commissions"), true);
  assert.equal(canEnterOperatorWorkspace(["merchant"], "/finance/merchant-store-commissions"), false);
});
