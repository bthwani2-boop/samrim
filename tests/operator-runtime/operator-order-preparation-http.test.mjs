import assert from "node:assert/strict";
import test from "node:test";
import { navigate, principal, withOperatorBrowser } from "./operator-browser-fixture.mjs";

test("Operator order selection reads preparation and the current policy for its owner-confirmed scope", { timeout: 180000 }, async () => {
  await withOperatorBrowser(async ui => {
    const actor = principal();
    const orderId = "order-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const storeId = "market-sanaa";
    const full = `/operations?orderId=${orderId}&storeId=${storeId}`;
    const path = `/v1/stores/${storeId}/orders/${orderId}/preparation`;
    const policyPath = "/v1/operators/order-stage-targets/CUSTOMER_PICKUP/PREPARING";
    const reads = () => ui.events.filter(event => event.owner === "dsh");
    const policyReads = () => reads().filter(event => event.path === policyPath);
    const policyScope = { fulfillmentMode: "CUSTOMER_PICKUP", stage: "PREPARING" };
    let status = 200;
    let policy = { ...policyScope, version: 3, targetMinutes: 15, warningMinutes: 0,
      approvedBy: actor.actorId, reason: "وقت تجهيز معتمد", effectiveAt: "2026-12-01T10:00:00Z" };
    ui.onDsh(async (req, send) => {
      assert.equal(req.method, "GET");
      assert.deepEqual(req.query, {});
      if (req.path === policyPath) {
        assert.equal(req.operation, "readOrderStageTarget");
        await send(policy ?? { code: "OWNER_UNAVAILABLE" }, policy ? 200 : 503);
        return true;
      }
      assert.equal(req.path, path);
      assert.equal(req.operation, "readOrderPreparation");
      await send(status === 200 ? { storeId, orderId, fulfillmentMode: "CUSTOMER_PICKUP", stage: "PREPARING", version: 3 } : { code: "NOT_FOUND" }, status);
      return true;
    });
    ui.setSession(actor, ["operations", "platform_policies"]);
    let page;
    const open = async (route, locator = "#operations-heading") => {
      await page?.close();
      page = await ui.page();
      await navigate(page, route);
      await page.locator(locator).waitFor();
    };
    await open("/operations");
    assert.equal(reads().length, 0);
    await open(`/operations/${orderId}`);
    assert.equal(await page.locator('input[name="orderId"]').inputValue(), orderId);
    assert.equal(await page.locator('input[name="storeId"]').inputValue(), "");
    assert.equal(reads().length, 0);
    for (const invalid of [`/operations?orderId=${orderId}&storeId=${storeId}&role=operator`, `/operations?orderId=${orderId}&storeId=${storeId}&storeId=other`]) {
      await open(invalid);
      await page.locator("main[aria-labelledby=operations-heading]").getByRole("alert").waitFor();
      assert.equal(await page.locator('input[name="orderId"]').inputValue(), "");
      assert.equal(await page.locator('input[name="storeId"]').inputValue(), "");
      assert.equal(reads().length, 0);
    }
    await open(`/operations/${orderId}?storeId=${storeId}`);
    await page.getByRole("region", { name: "مرحلة التجهيز المؤكدة" }).waitFor();
    assert.deepEqual(reads().map(event => event.path), [path, policyPath]);
    assert.ok(await page.getByText("قيد التجهيز", { exact: false }).isVisible());
    const target = () => page.getByRole("region", { name: "سياسة وقت المرحلة الحالية" });
    assert.ok(await target().getByText("15 دقيقة", { exact: true }).isVisible());
    assert.ok(await target().getByText("0 دقيقة", { exact: true }).isVisible());
    policy = { ...policyScope, version: 0 };
    await open(full);
    assert.ok(await target().getByText("لا يوجد وقت مستهدف معتمد", { exact: false }).isVisible());
    policy = null;
    await open(full);
    assert.ok(await target().getByRole("status").isVisible());
    assert.ok(await page.getByRole("region", { name: "مرحلة التجهيز المؤكدة" }).isVisible());
    assert.equal(policyReads().length, 3);
    status = 404;
    await open(full);
    await page.locator("main[aria-labelledby=operations-heading]").getByRole("alert").waitFor();
    assert.equal(await page.getByRole("region", { name: "مرحلة التجهيز المؤكدة" }).count(), 0);
    assert.equal(reads().length, 7);
    assert.equal(policyReads().length, 3);
    status = 200;
    ui.setSession(actor, ["operations"]);
    await open(full);
    assert.ok(await page.getByRole("region", { name: "مرحلة التجهيز المؤكدة" }).isVisible());
    assert.equal(await target().count(), 0);
    assert.equal(reads().length, 8);
    assert.equal(policyReads().length, 3);
    ui.setSession(actor, ["merchant"]);
    await open(full, "#workspace-denied-title");
    assert.equal(reads().length, 8);
    await page.close();
  });
});
