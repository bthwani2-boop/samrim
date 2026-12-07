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

test("Operator policy lookup binds the exact scope and optional historical version", { timeout: 180000 }, async () => {
  await withOperatorBrowser(async ui => {
    const actor = principal();
    const lookup = "/operations/stage-targets";
    const scope = "CUSTOMER_PICKUP:READY_FOR_PICKUP";
    const endpoint = "/v1/operators/order-stage-targets/CUSTOMER_PICKUP/READY_FOR_PICKUP";
    const reads = () => ui.events.filter(event => event.owner === "dsh");
    ui.onDsh(async (req, send) => {
      assert.equal(req.path, endpoint);
      assert.equal(req.method, "GET");
      assert.equal(req.operation, "readOrderStageTarget");
      if (req.query.version === "9") {
        await send({ error: "NOT_FOUND" }, 404);
      } else {
        assert.deepEqual(req.query, req.query.version === "1" ? { version: "1" } : {});
        await send({
          fulfillmentMode: "CUSTOMER_PICKUP", stage: "READY_FOR_PICKUP", version: req.query.version ? 1 : 2,
          targetMinutes: req.query.version ? 10 : 15, warningMinutes: 3,
          approvedBy: actor.actorId, reason: "وقت تجهيز معتمد", effectiveAt: "2026-12-01T10:00:00Z",
        });
      }
      return true;
    });
    ui.setSession(actor, ["operations", "platform_policies"]);
    const page = await ui.page();
    await navigate(page, "/operations");
    await page.getByRole("link", { name: /سياسات توقيت مراحل الطلب/ }).click();
    const form = page.getByRole("form", { name: "البحث في سياسات توقيت مراحل الطلب" });
    const result = page.getByRole("region", { name: /السياسة الحالية|الإصدار المطلوب/ });
    await form.waitFor();
    assert.equal(reads().length, 0);
    await form.getByRole("combobox").selectOption(scope);
    await form.getByRole("button", { name: "قراءة السياسة" }).click();
    await result.getByText("15 دقيقة", { exact: true }).waitFor();
    assert.deepEqual(reads().map(event => event.query), [{}]);
    for (const version of ["1", "9"]) {
      await form.getByRole("textbox").fill(version);
      await form.getByRole("button", { name: "قراءة السياسة" }).click();
      if (version === "1") {
        await result.getByText("10 دقيقة", { exact: true }).waitFor();
      } else {
        await page.getByText("الإصدار المطلوب غير موجود لهذه المرحلة ونوع التنفيذ.").waitFor();
        assert.equal(await result.count(), 0);
      }
    }
    const canonical = `${lookup}?scope=${encodeURIComponent(scope)}`;
    for (const invalid of [
      `${lookup}?scope=CUSTOMER_PICKUP:READY_FOR_DISPATCH`,
      `${canonical}&version=9007199254740992`,
      `${canonical}&version=1&version=2`,
      `${canonical}&role=operator`,
    ]) {
      await navigate(page, invalid);
      await page.getByText("اختر نوع التنفيذ والمرحلة، وأدخل رقم إصدار صحيحًا عند البحث في السجل.").waitFor();
      assert.equal(await result.count(), 0);
      assert.equal(reads().length, 3);
    }
    ui.setSession(actor, ["operations"]);
    await navigate(page, canonical);
    await page.getByText("تتطلب قراءة السياسة صلاحيتَي العمليات وسياسات المنصة.").waitFor();
    assert.equal(await form.count(), 0);
    assert.equal(reads().length, 3);
    await page.close();
  });
});

test("Policy approval retains the exact command after an uncertain receipt", { timeout: 180000 }, async () => {
  await withOperatorBrowser(async ui => {
    const actor = principal();
    const scope = { fulfillmentMode: "CUSTOMER_PICKUP", stage: "CREATED" };
    const path = "/v1/operators/order-stage-targets/CUSTOMER_PICKUP/CREATED";
    const commands = [];
    ui.onDsh(async (req, send) => {
      assert.equal(req.path, path);
      if (req.method === "GET") {
        assert.equal(req.operation, "readOrderStageTarget");
        await send({ ...scope, version: 0 });
      } else {
        assert.equal(req.method, "PATCH");
        assert.equal(req.operation, "approveOrderStageTarget");
        commands.push(req.body);
        if (commands.length === 1) {
          await send({ error: "OPERATION_RESULT_UNKNOWN" }, 503);
        } else {
          assert.deepEqual(commands[1], commands[0]);
          const { targetMinutes, warningMinutes, reason } = commands[0];
          await send({ target: { ...scope, version: 1, targetMinutes, warningMinutes, reason,
            approvedBy: actor.actorId, effectiveAt: "2026-12-07T11:00:00Z" }, replay: true });
        }
      }
      return true;
    });
    ui.setSession(actor, ["platform_policies", "operations"]);
    const page = await ui.page();
    await navigate(page, "/policies/stage-targets?scope=CUSTOMER_PICKUP%3ACREATED");
    const form = page.getByRole("form", { name: "اعتماد سياسة وقت المرحلة" });
    await form.getByLabel("الوقت المستهدف بالدقائق").fill("30");
    await form.getByLabel("وقت التنبيه بالدقائق").fill("0");
    await form.getByLabel("سبب الاعتماد").fill("هدف تجهيز معتمد");
    await form.getByRole("button", { name: "اعتماد الإصدار" }).click();
    await page.getByText("تعذّر تأكيد الاعتماد.", { exact: false }).waitFor();
    assert.equal(commands[0].expectedVersion, 0);
    assert.equal(commands[0].targetMinutes, 30);
    await page.reload({ waitUntil: "domcontentloaded" });
    await form.getByRole("button", { name: "إعادة محاولة الاعتماد" }).click();
    await page.getByText("اعتمد DSH الإصدار 1.", { exact: false }).waitFor();
    assert.equal(commands.length, 2);
    await page.close();
  });
});
