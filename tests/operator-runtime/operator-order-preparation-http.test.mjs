import assert from "node:assert/strict";
import test from "node:test";
import { navigate, principal, withOperatorBrowser } from "./operator-browser-fixture.mjs";

test("Operator order selection and issued links reach only the admitted DSH preparation read", { timeout: 180000 }, async () => {
  await withOperatorBrowser(async ui => {
    const actor = principal();
    const orderId = "order-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const storeId = "market-sanaa";
    const full = `/operations?orderId=${orderId}&storeId=${storeId}`;
    const path = `/v1/stores/${storeId}/orders/${orderId}/preparation`;
    const reads = () => ui.events.filter(event => event.owner === "dsh");
    let status = 200;
    ui.onDsh(async (req, send) => {
      assert.equal(req.path, path);
      assert.equal(req.method, "GET");
      assert.equal(req.operation, "readOrderPreparation");
      assert.deepEqual(req.query, {});
      await send(status === 200 ? { storeId, orderId, fulfillmentMode: "CUSTOMER_PICKUP", stage: "PREPARING", version: 3 } : { code: "NOT_FOUND" }, status);
      return true;
    });
    ui.setSession(actor, ["operations"]);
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
    assert.equal(reads().length, 1);
    assert.ok(await page.getByText("قيد التجهيز", { exact: false }).isVisible());
    status = 404;
    await open(full);
    await page.locator("main[aria-labelledby=operations-heading]").getByRole("alert").waitFor();
    assert.equal(await page.getByRole("region", { name: "مرحلة التجهيز المؤكدة" }).count(), 0);
    assert.equal(reads().length, 2);
    ui.setSession(actor, ["merchant"]);
    await open(full, "#workspace-denied-title");
    assert.equal(reads().length, 2);
    await page.close();
  });
});
