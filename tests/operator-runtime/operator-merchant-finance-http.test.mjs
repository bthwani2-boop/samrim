import assert from "node:assert/strict";
import { test } from "node:test";
import { navigate, principal, withOperatorBrowser } from "./operator-browser-fixture.mjs";

const route = "/finance/merchant-store-commissions";
const aliases = [
  ["/finance/partner-store-commissions", route],
  ["/finance/partner-commission-receivables", "/finance/merchant-commission-receivables"],
];
const amount = "9007199254740993";
const proposal = {
  version: 2, operationId: "proposal-0002", storeRelation: "DIRECT", feeModel: "SUBSCRIPTION",
  collector: "STORE_MANAGED", currency: "YER", commissionBasisPoints: null,
  subscriptionAmountYer: amount, subscriptionPeriodDays: 30, fulfillmentModes: ["CUSTOMER_PICKUP"],
  proposedEffectiveAt: "2027-01-01T00:00:00Z", reviewState: "REVIEW_APPROVED_PENDING_ACTIVATION",
};

test("Operator finance admits canonical and issued links, projects exact owner receipts, and denies mismatched or unavailable scope", { timeout: 180000 }, async () => {
  await withOperatorBrowser(async ui => {
    const actor = principal("operator-finance");
    let standingMode = "ready", agreementMode = "ready";
    ui.onDsh(async (request, send) => {
      assert.equal(request.operation, "getOperatorStoreFinancialStanding");
      assert.equal(request.method, "GET");
      assert.ok(["/v1/operators/stores/store-a/financial-standing", "/v1/operators/stores/absent/financial-standing"].includes(request.path));
      const storeId = request.path.split("/")[4];
      if (storeId === "absent") await send({code:"STORE_NOT_FOUND"},404);
      else if (standingMode === "denied") await send({code:"STORE_OPERATION_FORBIDDEN"},403);
      else if (standingMode === "unavailable") await send({code:"STORE_OWNER_UNAVAILABLE"},503);
      else await send({actorId:standingMode==="foreign"?"foreign-operator":actor.actorId,storeId,ownerActorId:"merchant-private",relation:standingMode==="changed"?"MARKETPLACE":"DIRECT"});
      return true;
    });
    ui.onWlt(async (request, send) => {
      assert.equal(request.operation, "getOperatorCommercialAgreementReview");
      assert.equal(request.path, "/v1/operators/stores/store-a/commercial-agreement");
      assert.equal(request.method, "GET");
      if(agreementMode==="denied") await send({error:"FORBIDDEN"},403);
      else await send({storeId:agreementMode==="foreign"?"foreign-store":"store-a",proposal:agreementMode==="absent"?null:proposal});
      return true;
    });
    const ownerCalls = () => ui.events.filter(e => e.owner === "dsh" || e.owner === "wlt");
    const wltCount = () => ownerCalls().filter(e => e.owner === "wlt").length;
    let page;
    const open = async (path, selector) => {
      await page?.close(); page=await ui.page(); await navigate(page,path);
      await page.locator(selector).first().waitFor();
    };
    for(const [legacy, canonical] of aliases){
      ui.setSession(actor,["finance"]);
      await page?.close();page=await ui.page();await navigate(page,legacy);
      await page.waitForURL("**"+canonical,{timeout:15000});
      await page.locator("main h1").first().waitFor();
      ui.setSession(actor,["merchant"]);
      await open(legacy,"#workspace-denied-title");
      assert.equal(new URL(page.url()).pathname,legacy);
      assert.equal(await page.locator('a[href="'+canonical+'"]').count(),0);
      await open(canonical,"#workspace-denied-title");
    }
    ui.setSession(actor,["finance"]);
    await open("/finance",'form[action="'+route+'"]');
    assert.equal(ownerCalls().length,0);
    ui.setSession(actor,["merchant"]);
    await open("/finance","#workspace-denied-title");
    assert.equal(await page.locator('form[action="'+route+'"]').count(),0);
    ui.setSession(actor,["finance"]);
    await open(route+"?storeId=store-a",'[data-owner-readback="ready"]');
    assert.match(await page.locator("main").innerText(),new RegExp(amount));
    assert.doesNotMatch(await page.locator("main").innerText(),/merchant-private/);
    assert.equal(await page.locator('[data-dsh-standing="ready"]').count(),1);
    standingMode="changed";
    await open(route+"?storeId=store-a",'[data-standing-mismatch="true"]');
    assert.equal(await page.locator("select[name=feeModel]").count(),0);
    for(const [mode,status] of [["unavailable","unavailable"],["denied","denied"],["foreign","invalid"]]){
      standingMode=mode;const before=wltCount();
      await open(route+"?storeId=store-a",'[data-dsh-standing="'+status+'"]');
      assert.equal(wltCount(),before);
      assert.doesNotMatch(await page.locator("main").innerText(),/9007199254740993|foreign-operator|merchant-private/);
      assert.equal(await page.locator("select[name=feeModel]").count(),0);
    }
    standingMode="ready";
    let before=wltCount();
    await open(route+"?storeId=absent",'[data-dsh-standing="absent"]');
    assert.equal(wltCount(),before);
    agreementMode="absent";
    await open(route+"?storeId=store-a",'[data-owner-readback="absent"]');
    agreementMode="foreign";
    await open(route+"?storeId=store-a",'main [role="alert"]');
    assert.equal(await page.locator('[data-owner-readback="ready"]').count(),0);
    agreementMode="denied";
    await open(route+"?storeId=store-a",'[data-dsh-standing="denied"]');
    assert.equal(await page.locator('[data-owner-readback="ready"]').count(),0);
    agreementMode="ready";
    before=ownerCalls().length;
    await open(route+"?storeId=store-a&storeId=store-b",'main [role="alert"]');
    assert.equal(ownerCalls().length,before);
    ui.setSession(actor,["merchant"]);
    await open(route+"?storeId=store-a","#workspace-denied-title");
    assert.equal(ownerCalls().length,before);
    ui.online(false);
    await open(aliases[0][0],"#workspace-denied-title");
    assert.equal(new URL(page.url()).pathname,aliases[0][0]);
    assert.equal(ownerCalls().length,before);
    await page.close();
  });
});
