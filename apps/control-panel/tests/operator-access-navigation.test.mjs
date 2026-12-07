import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { identityOperatorPermissions } from "@bthwani/identity";
import { operatorPermissionLabels } from "../src/features/access/operator-permission-labels.ts";
import { operatorPermissionRecovery } from "../src/features/access/operator-permission-recovery.ts";
import {
  canEnterOperatorWorkspace,
  findWorkspaceEntry, visibleWorkspaceEntries, workspaceGroupLabels, workspaceRegistry, workspaceSubsections,
} from "../src/features/navigation/workspace-registry.ts";

test("permission recovery preserves exact original command across reload and refuses foreign or invalid generations", () => {
  const values = new Map();
  const storage = {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
  };
  const attempt = { permission: "operations", state: "ACTIVE", expectedVersion: 0, operationId: "operation-0001", reason: "Reviewed synthetic permission" };
  const open = () => operatorPermissionRecovery("operator-original", "operator-target");
  assert.deepEqual(open().retain(storage, attempt), attempt);
  assert.deepEqual(open().read(storage), attempt);
  assert.equal(operatorPermissionRecovery("operator-other", "operator-target").read(storage), null);
  assert.equal(operatorPermissionRecovery("operator-original", "operator-other").read(storage), null);
  assert.throws(() => open().retain(storage, { ...attempt, operationId: "operation-0002" }));
  assert.throws(() => open().clear(storage, { ...attempt, permission: "finance" }));
  assert.deepEqual(open().read(storage), attempt);
  assert.throws(() => open().clear({ ...storage, removeItem() {} }, attempt), /UNCONFIRMED/);
  open().clear(storage, attempt);
  assert.equal(open().read(storage), null);
  assert.throws(() => open().retain({ ...storage, setItem() {} }, attempt), /UNCONFIRMED/);
  for (const invalid of [{ ...attempt, permission: "invalid" }, { ...attempt, expectedVersion: -1 }, { ...attempt, reason: "short" }, { ...attempt, extra: true }]) {
    assert.throws(() => open().retain(storage, invalid));
  }
  assert.throws(() => operatorPermissionRecovery("operator-original", "operator-original"));
});

// Independent expected projection; the actual server authorization is separate.
const routesByGrant = {
  operations: ["/operations", "/captains"],
  merchant: ["/merchants"],
  catalog: ["/catalog"],
  marketing: ["/marketing"],
  finance: ["/finance"],
  hr: ["/hr"],
  platform_policies: ["/policies"],
};
const grants = Object.keys(routesByGrant);
const deniedRoutes = ["/customers", "/notifications", "/studio", "/unknown", "/operations-other", "/"];

test("permission names and labels project the Identity owner without invented grants", () => {
  assert.deepEqual([...identityOperatorPermissions], grants);
  assert.deepEqual(Object.keys(operatorPermissionLabels), grants);
  for (const grant of grants) {
    assert.ok(operatorPermissionLabels[grant].trim());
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

test("absence of admitted grants and unrelated permissions never expose scoped destinations", () => {
  assert.deepEqual(visibleWorkspaceEntries([]), []);
  for (const [permission, routes] of Object.entries(routesByGrant)) {
    for (const route of routes) {
      assert.equal(canEnterOperatorWorkspace([], route), false);
      for (const granted of grants) {
        assert.equal(canEnterOperatorWorkspace([granted], route), granted === permission);
      }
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
  assert.deepEqual(visibleWorkspaceEntries(["marketing"]).map(entry => entry.href), ["/workspace", "/marketing"]);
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
    assert.ok(existsSync(new URL(`../app/(workspace)${section.href}/page.tsx`, import.meta.url)), section.href);
  }
});

test("canonical merchant and store labels remain without changing grants", () => {
  assert.equal(findWorkspaceEntry("/merchants")?.label, "التجار والمتاجر");
  assert.equal(findWorkspaceEntry("/merchants")?.permission, "merchant");
  assert.deepEqual(workspaceSubsections.filter(entry => entry.parent === "/merchants").slice(0, 2).map(entry => entry.label), [
    "مراجعة المتاجر غير المنشورة", "متاجر السوق",
  ]);
  for (const [relative, label] of [
    ["app/(workspace)/merchants/page.tsx", "إدارة التجار والمتاجر"],
    ["src/features/stores/stores-workspace.tsx", "التجار والمتاجر"],
    ["app/(workspace)/finance/merchant-store-commissions/page.tsx", "عمولات المتاجر"],
    ["app/(workspace)/finance/merchant-commission-receivables/page.tsx", "ذمم عمولات التجار"],
    ["app/(workspace)/merchants/public-stores/page.tsx", "صلاحية إدارة التجار"],
    ["app/(workspace)/merchants/public-stores/[storeId]/page.tsx", "صلاحية إدارة التجار"],
  ]) {
    const source = readFileSync(new URL(`../${relative}`, import.meta.url), "utf8");
    assert.ok(source.includes(label), relative);
    assert.doesNotMatch(source, /الشركاء|شريك/, relative);
  }
});

test("retired nonfunctional destinations are absent from the route tree and navigation", () => {
  const retired = ["/catalog/import","/catalog/proposals","/catalog/trash","/customers/[actorId]","/customers","/finance/beneficiary-settlement/[actorType]","/finance/cash-custody","/finance/customer-withdrawals","/marketing/content","/marketing/customers/[actorId]","/marketing/customers","/marketing/promotions","/merchants/[caseId]","/merchants/actors/[actorId]","/merchants/new","/merchants/store-access","/notifications","/operations/customer-withdrawals","/policies/stage-sla","/studio"];
  for (const href of retired) {
    assert.equal(existsSync(new URL(`../app/(workspace)${href}/page.tsx`, import.meta.url)), false, href);
    assert.equal(workspaceRegistry.some(entry => entry.href === href), false, href);
    assert.equal(workspaceSubsections.some(entry => entry.href === href), false, href);
  }
  // Issued financial links retain a protected unavailable response, not a new action.
  assert.equal(workspaceSubsections.some(entry => entry.href === "/finance/merchant-commission-receivables"), false);
  assert.equal(canEnterOperatorWorkspace(["finance"], "/finance/merchant-commission-receivables"), true);
  assert.equal(canEnterOperatorWorkspace(["marketing"], "/finance/merchant-commission-receivables"), false);
});

test("finance entry exposes the admitted agreement workflow instead of an unavailable placeholder", () => {
  const source = readFileSync(new URL("../app/(workspace)/finance/page.tsx", import.meta.url), "utf8");
  assert.match(source, /action="\/finance\/merchant-store-commissions"/);
  assert.match(source, /name="storeId"/);
  assert.match(source, /method="get"/);
  assert.equal(canEnterOperatorWorkspace(["finance"], "/finance/merchant-store-commissions"), true);
  assert.equal(canEnterOperatorWorkspace(["merchant"], "/finance/merchant-store-commissions"), false);
});
