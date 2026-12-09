import assert from "node:assert/strict";
import { test } from "node:test";
import { eventually, navigate, principal, withOperatorBrowser } from "./operator-browser-fixture.mjs";

const city = "sanaa";
const base = "/v1/operators/cities/" + city + "/";
const actor = principal("operator-original");
const stamp = () => new Date().toISOString();

test("Operator policy controls read and reconcile versioned DSH owner commands without relays", { timeout: 180000 }, async () => {
  await withOperatorBrowser(async ui => {
    let operational={cityId:city,version:1,maxPauseSeconds:3600,maxPreparationMinutes:30,changedByActor:actor.actorId,changeReason:"Synthetic baseline",updatedAt:stamp()};
    let delivery={cityId:city,version:4,radiusMetres:18000,updatedAt:stamp(),distanceBands:[{upToMeters:2000,ratePerKmMinor:300},{upToMeters:null,ratePerKmMinor:200}]};
    const fulfillment=new Map(["DIRECT","MARKETPLACE"].map(relation=>[relation,{cityId:city,relation,version:0,allowedModes:[]}]));
    const registration=new Map(["DIRECT","MARKETPLACE"].map(relation=>[relation,{cityId:city,relation,version:0,enabled:false}]));
    const entries=[operational], registrations=new Map(["DIRECT","MARKETPLACE"].map(r=>[r,[]])), effects=new Map();
    let lose=false, foreign=false, offline=false, conflict=false;
    const calls=()=>ui.events.filter(e=>e.owner==="dsh");
    const writes=()=>calls().filter(e=>e.method==="PATCH");
    const privateCalls=()=>calls().filter(e=>e.operation);
    ui.onDsh(async (req,send)=>{
      if(req.path==="/v1/public/cities"){
        assert.equal(req.method,"GET");
        assert.equal(req.operation,undefined);
        assert.deepEqual(req.query,{limit:"50"});
        await send(offline?{error:"OWNER_UNAVAILABLE"}:{items:[city],revision:1},offline?503:200);return true;
      }
      assert.ok(req.path.startsWith(base),req.path);
      const path=req.path.slice(base.length);
      if(offline){await send({code:"OPERATIONAL_POLICY_UNAVAILABLE"},503);return true}
      const pieces=path.split("/"),kind=pieces[0],relation=pieces[1];
      const policy=kind==="store-availability-policy"?operational:kind==="delivery-policy"?delivery:kind==="fulfillment-policy"?fulfillment.get(relation):kind==="store-registration-policy"?registration.get(relation):null;
      assert.ok(policy,path);
      if(path==="delivery-policy/preview"){
        assert.equal(req.operation,"previewCityDeliveryPolicy");
        assert.equal(req.method,"POST");
        assert.deepEqual(req.body,{expectedVersion:delivery.version,radiusMetres:20000,distanceMetres:2001,distanceBands:delivery.distanceBands});
        await send({cityId:city,version:delivery.version,radiusMetres:20000,distanceMetres:2001,feeYer:"601",payable:false});return true;
      }
      const operations={
        "store-availability-policy":["getCityStoreOperationalPolicy","replaceCityStoreOperationalPolicy","listCityStoreOperationalPolicyHistory"],
        "delivery-policy":["getCityDeliveryPolicy","replaceCityDeliveryPolicy"],
        "fulfillment-policy":["getCityFulfillmentPolicy","replaceCityFulfillmentPolicy"],
        "store-registration-policy":["getOperatorStoreRegistrationPolicy","changeOperatorStoreRegistrationPolicy","listOperatorStoreRegistrationPolicyHistory"],
      }[kind];
      if(req.method==="GET"){
        if(path.endsWith("/history")){
          assert.equal(req.operation,operations[2]);
          assert.equal(req.query.limit,"10");
          await send(kind==="store-registration-policy"?{cityId:city,relation,entries:registrations.get(relation).slice().reverse()}:{cityId:city,entries:entries.slice().reverse()});return true;
        }
        assert.equal(req.operation,operations[0]);
        await send(foreign&&kind==="store-availability-policy"?{...policy,cityId:"different-city"}:policy);return true;
      }
      assert.equal(req.method,"PATCH");
      assert.equal(req.operation,operations[1]);
      const cmd=req.body;
      assert.ok(typeof cmd.operationId==="string"&&cmd.operationId.length>0);
      const key=JSON.stringify([path,cmd.operationId]),prev=effects.get(key);
      if(prev){
        assert.deepEqual(cmd,prev.command,"reconciliation must retain exact logical command");
        await send({policy:prev.policy,replay:true});return true;
      }
      if(conflict||cmd.expectedVersion!==policy.version){await send({code:"OPERATIONAL_POLICY_VERSION_CONFLICT"},409);return true}
      let next;
      const update={...policy,version:policy.version+1,updatedAt:stamp()};
      switch(kind){
        case "store-availability-policy":
          assert.deepEqual(Object.keys(cmd).sort(),["expectedVersion","maxPauseSeconds","maxPreparationMinutes","operationId","reason"]);
          next={...update,maxPauseSeconds:cmd.maxPauseSeconds,maxPreparationMinutes:cmd.maxPreparationMinutes,changedByActor:actor.actorId,changeReason:cmd.reason};
          operational=next;entries.push(next);break;
        case "delivery-policy":
          assert.deepEqual(Object.keys(cmd).sort(),["distanceBands","expectedVersion","operationId","radiusMetres","reason"]);
          next={...update,radiusMetres:cmd.radiusMetres,distanceBands:cmd.distanceBands};delivery=next;break;
        case "fulfillment-policy":
          assert.deepEqual(Object.keys(cmd).sort(),["allowedModes","expectedVersion","operationId","reason"]);
          next={...update,allowedModes:cmd.allowedModes,changedByActor:actor.actorId,reason:cmd.reason};fulfillment.set(relation,next);break;
        case "store-registration-policy":
          assert.deepEqual(Object.keys(cmd).sort(),["enabled","expectedVersion","operationId","reason","termsText","termsVersion"]);
          next={...update,enabled:cmd.enabled,termsVersion:cmd.termsVersion,termsText:cmd.termsText,changedByActor:actor.actorId,changeReason:cmd.reason};
          registration.set(relation,next);registrations.get(relation).push(next);break;
        default: assert.fail(path);
      }
      effects.set(key,{command:cmd,policy:next});
      if(lose){lose=false;await send({code:"OPERATION_RESULT_UNKNOWN"},503)}
      else await send({policy:next,replay:false});
      return true;
    });
    let page;
    const open=async(route,selector)=>{
      await page?.close();page=await ui.page();await navigate(page,route);
      await page.locator(selector).first().waitFor();
    };
    ui.setSession(actor,["operations"]);
    await open("/policies","#workspace-denied-title");
    assert.equal(calls().length,0);
    ui.setSession(actor,["platform_policies"]);
    await open("/policies","#policies-title");
    assert.equal(await page.locator('a[href="/finance"]').count(),0);
    assert.equal(await page.locator('a[href="/policies/stage-sla"]').count(),0);
    const area=()=>page.locator("#city-availability-policy");
    const cityForm=()=>area().locator("form").first();
    const edit=()=>area().locator("form").nth(1);
    const limits=()=>edit().getByRole("spinbutton");
    const reason=()=>edit().locator("textarea");
    const submit=()=>edit().locator('button[type="submit"]');
    async function selectCity(){
      await cityForm().locator("details summary").click();
      await cityForm().locator("details input").fill(city);
      await cityForm().locator('button[type="submit"]').click();
      await eventually(async()=>await limits().first().inputValue()===String(operational.maxPauseSeconds),"operational projection not rendered");
    }
    assert.equal(privateCalls().length,0);
    await selectCity();
    // General policy authority admits reads and preview, never a mutation.
    assert.equal(await limits().first().isDisabled(),true);
    assert.equal(await limits().nth(1).isDisabled(),true);
    assert.equal(await reason().isDisabled(),true);
    assert.equal(await submit().isDisabled(),true);
    const readOnlyFulfillment=page.locator('#city-fulfillment-policy [data-scope]').last();
    await readOnlyFulfillment.getByRole("button").first().click();
    await readOnlyFulfillment.locator('input[type="checkbox"]').first().waitFor();
    assert.equal(await readOnlyFulfillment.locator('input[type="checkbox"]').first().isDisabled(),true);
    assert.equal(await readOnlyFulfillment.locator("textarea").isDisabled(),true);
    assert.equal(await readOnlyFulfillment.getByRole("button",{name:"اعتماد طرق التنفيذ لدى DSH",exact:true}).isDisabled(),true);
    await page.locator("#delivery-policy-radius").fill("20000");
    await page.locator("#delivery-policy-distance").fill("2001");
    const readOnlyDelivery=page.locator("section").filter({has:page.locator("#delivery-policy-radius")}).last();
    await readOnlyDelivery.getByRole("button",{name:"معاينة الحساب من DSH",exact:true}).click();
    await eventually(()=>calls().filter(e=>e.operation==="previewCityDeliveryPolicy").length===1,"read-only preview not dispatched");
    const previewFee="تقدير الرسوم: "+new Intl.NumberFormat("ar-YE").format(601n)+" ريال يمني";
    await readOnlyDelivery.getByRole("status").filter({hasText:previewFee}).waitFor();
    assert.equal(await page.locator("#delivery-policy-reason").isDisabled(),true);
    assert.equal(await readOnlyDelivery.getByRole("button",{name:"حفظ سياسة التوصيل لدى DSH",exact:true}).isDisabled(),true);
    assert.equal(writes().length,0);
    // Operations authority permits operational writes, not registration writes.
    ui.setSession(actor,["platform_policies","operations"]);
    await open("/policies/store-registration","main form");
    const readOnlyRegistrationRead=page.locator("main form").first();
    await readOnlyRegistrationRead.locator("details summary").click();
    await readOnlyRegistrationRead.locator("details input").fill(city);
    await readOnlyRegistrationRead.locator('button[type="submit"]').click();
    await page.locator('section[aria-label="السياسة الفعلية لدى DSH"]').waitFor();
    const readOnlyRegistrationEdit=page.locator("main form").last();
    assert.equal(await readOnlyRegistrationEdit.locator('input[type="checkbox"]').first().isDisabled(),true);
    assert.equal(await readOnlyRegistrationEdit.locator("textarea").first().isDisabled(),true);
    assert.equal(await readOnlyRegistrationEdit.locator('button[type="submit"]').isDisabled(),true);
    assert.equal(writes().length,0);
    await open("/policies","#policies-title");
    await selectCity();
    const baselineWrites=writes().length;
    assert.equal(await submit().isDisabled(),true,"reason required");
    await reason().fill("\u0085");
    assert.equal(await submit().isDisabled(),true,"owner rejects whitespace-only policy reason");
    await reason().fill("\uFEFF");
    assert.equal(await submit().isDisabled(),false,"owner whitespace semantics must not be replaced by ECMAScript trim");
    await reason().fill("");
    assert.equal(writes().length,baselineWrites);
    await limits().first().fill("900");
    await limits().nth(1).fill("25");
    await reason().fill("Synthetic operational review");
    await submit().click();
    await eventually(()=>operational.version===2,"city command not recorded");
    await eventually(async()=>await reason().inputValue()==="","confirmed readback did not clear draft");
    assert.equal(operational.maxPauseSeconds,900);
    assert.equal(operational.maxPreparationMinutes,25);
    assert.equal(effects.size,1);
    assert.equal(writes().length,1);
    await limits().first().fill("600");
    await reason().fill("Synthetic lost receipt");
    lose=true;
    await submit().click();
    await eventually(()=>operational.version===3,"lost receipt fixture did not record");
    await eventually(async()=>!(await submit().isDisabled())&&await area().getByRole("alert").count()>0,"unknown command not available for reconciliation");
    assert.equal(await limits().first().isDisabled(),true);
    await submit().click();
    await eventually(async()=>await reason().inputValue()==="","same command did not reconcile");
    assert.deepEqual(writes()[1].body,writes()[2].body);
    assert.equal(effects.size,2);
    assert.equal(operational.version,3);
    assert.equal(operational.maxPauseSeconds,600);
    // Real owner history read; a historical value is not applied until reviewed.
    const historyButton=page.getByRole("button",{name:"\u0642\u0631\u0627\u0621\u0629 \u0633\u062c\u0644 \u0627\u0644\u0625\u0635\u062f\u0627\u0631\u0627\u062a"});
    await historyButton.click();
    await page.getByText("Synthetic baseline",{exact:false}).waitFor();
    await page.locator("ol li").filter({hasText:"Synthetic baseline"}).getByRole("button").click();
    assert.equal(await limits().first().inputValue(),"3600");
    assert.equal(await limits().nth(1).inputValue(),"30");
    assert.equal(effects.size,2);
    // A stale write must never change the synthetic owner.
    await limits().first().fill("601");
    await reason().fill("Synthetic stale version");
    conflict=true;await submit().click();
    await eventually(()=>writes().length===4,"stale command not dispatched");
    await area().getByRole("alert").filter({hasText:"\u062a\u0639\u0627\u0631\u0636 \u0625\u0635\u062f\u0627\u0631 \u0627\u0644\u0633\u064a\u0627\u0633\u0629"}).waitFor();
    assert.equal(await limits().first().isDisabled(),true);
    assert.equal(operational.version,3);
    assert.equal(effects.size,2);
    conflict=false;
    await cityForm().locator('button[type="submit"]').click();
    await eventually(async()=>await limits().first().inputValue()==="600","fresh city read did not restore");
    // The delivery preview is read-only and reports the exact fee.
    await page.locator("#delivery-policy-radius").fill("20000");
    await page.locator("#delivery-policy-distance").fill("2001");
    const deliveryArea=page.locator("section").filter({has:page.locator("#delivery-policy-radius")}).last();
    await deliveryArea.getByRole("button",{name:"معاينة الحساب من DSH",exact:true}).click();
    await eventually(()=>calls().filter(e=>e.operation==="previewCityDeliveryPolicy").length===2,"delivery preview not dispatched");
    await deliveryArea.getByRole("status").filter({hasText:previewFee}).waitFor();
    assert.equal(delivery.version,4);
    await page.locator("#delivery-policy-reason").fill("\u0085");
    assert.equal(await deliveryArea.getByRole("button",{name:"حفظ سياسة التوصيل لدى DSH",exact:true}).isDisabled(),true,"owner rejects whitespace-only delivery reason");
    await page.locator("#delivery-policy-reason").fill("Synthetic delivery review");
    lose=true;
    await deliveryArea.getByRole("button",{name:"حفظ سياسة التوصيل لدى DSH",exact:true}).click();
    await eventually(()=>delivery.version===5,"delivery policy not recorded");
    const recover=page.getByRole("button",{name:"إعادة نفس العملية والتحقق"});
    await recover.waitFor();
    await eventually(async()=>!(await recover.isDisabled()),"delivery command not available for recovery");
    await recover.click();
    await eventually(async()=>await page.locator("#delivery-policy-radius").inputValue()==="20000","delivery readback missing");
    const deliveryWrites=writes().filter(e=>e.operation==="replaceCityDeliveryPolicy");
    assert.equal(deliveryWrites.length,2);
    assert.deepEqual(deliveryWrites[0].body,deliveryWrites[1].body);
    assert.equal(delivery.version,5);
    assert.equal(effects.size,3);
    // The two fulfillment relations are independent.
    const direct=page.locator('#city-fulfillment-policy [data-scope]').last();
    assert.equal(await direct.getAttribute("data-scope"),JSON.stringify([actor.actorId,city,"DIRECT"]));
    await direct.getByRole("button").first().click();
    await direct.getByRole("checkbox",{name:"استلام العميل من المتجر",exact:true}).check();
    await direct.locator("textarea").fill("Synthetic fulfillment review");
    await direct.getByRole("button",{name:"اعتماد طرق التنفيذ لدى DSH",exact:true}).click();
    await eventually(()=>fulfillment.get("DIRECT").version===1,"direct fulfillment policy not recorded");
    assert.deepEqual(fulfillment.get("DIRECT").allowedModes,["CUSTOMER_PICKUP"]);
    assert.equal(fulfillment.get("MARKETPLACE").version,0);
    // Fresh read rejects a different city, without enabling new mutations.
    foreign=true;await open("/policies","#policies-title");
    await cityForm().locator("details summary").click();
    await cityForm().locator("details input").fill(city);
    await cityForm().locator('button[type="submit"]').click();
    await eventually(async()=>await area().getByRole("alert").count()>0&&await limits().first().isDisabled(),"foreign city was admitted");
    assert.equal(await submit().isDisabled(),true);
    foreign=false;
    // Merchant authority admits registration but not operational mutations.
    ui.setSession(actor,["platform_policies","merchant"]);
    await open("/policies","#policies-title");
    await selectCity();
    assert.equal(await limits().first().isDisabled(),true);
    assert.equal(await submit().isDisabled(),true);
    await open("/policies/store-registration","main form");
    const registrationRead=page.locator("main form").first();
    await registrationRead.locator("details summary").click();
    await registrationRead.locator("details input").fill(city);
    await registrationRead.locator('button[type="submit"]').click();
    const registrationEdit=page.locator("main form").last();
    await registrationEdit.locator('input[type="checkbox"]').first().check();
    await registrationEdit.locator('input:not([type="checkbox"])').first().fill("terms-v1");
    await registrationEdit.locator("textarea").first().fill("Synthetic registration terms");
    await registrationEdit.locator("textarea").nth(1).fill("Synthetic terms review");
    await registrationEdit.locator('input[type="checkbox"]').last().check();
    lose=true;
    await registrationEdit.locator('button[type="submit"]').click();
    await eventually(()=>[...registration.values()].some(p=>p.version===1),"registration policy not recorded");
    await eventually(async()=>!(await registrationEdit.locator('button[type="submit"]').isDisabled())&&await page.getByRole("alert").count()>0,"registration recovery unavailable");
    const registrationWrites=()=>writes().filter(e=>e.operation==="changeOperatorStoreRegistrationPolicy");
    assert.equal(registrationWrites().length,1);
    // Revocation must disable replay without erasing the uncertain command.
    ui.setSession(actor,["platform_policies"]);
    await page.reload();
    await eventually(async()=>await registrationEdit.locator("textarea").first().inputValue()==="Synthetic registration terms"&&await registrationEdit.locator('button[type="submit"]').isDisabled(),"revoked registration replay was offered or command lost");
    assert.equal(registrationWrites().length,1);
    ui.setSession(actor,["platform_policies","merchant"]);
    await page.reload();
    await eventually(async()=>await registrationEdit.locator("textarea").first().inputValue()==="Synthetic registration terms"&&!(await registrationEdit.locator('button[type="submit"]').isDisabled()),"registration command not restored");
    await registrationEdit.locator('button[type="submit"]').click();
    await eventually(()=>registrationWrites().length===2,"original registration replay missing");
    assert.deepEqual(registrationWrites()[1].body,registrationWrites()[0].body);
    await eventually(async()=>await registrationEdit.locator("textarea").nth(1).inputValue()==="","registration readback not settled");
    assert.equal([...registration.values()].filter(p=>p.version===1).length,1);
    assert.equal([...registration.values()].find(p=>p.version===1).termsText,"Synthetic registration terms");
    await page.close();
    // Confirmed guest, permission absence and owner outage cannot reach DSH private operations.
    const before=privateCalls().length;
    ui.setSession(actor,["operations"]);await open("/policies/store-registration","#workspace-denied-title");
    assert.equal(privateCalls().length,before);
    ui.setSession(null);await open("/policies","#workspace-denied-title");
    assert.equal(privateCalls().length,before);
    ui.setSession(actor,["platform_policies"]);ui.online(false);
    await open("/policies","#workspace-denied-title");
    assert.equal(privateCalls().length,before);
    await page.close();
  });
});

test("Operator Store pause and resume are owner-versioned and reconcile the original command", { timeout: 120000 }, async () => {
  await withOperatorBrowser(async ui=>{
    const path="/v1/stores/store-a/availability", route="/operations/store-availability?storeId=store-a";
    let availability={storeId:"store-a",timezone:"Asia/Aden",weekly:[{weekday:1,opens:540,closes:720}],preparationMinutes:15,version:1,actingActorId:actor.actorId,reason:"Synthetic initial availability"};
    let lose=false,wrongActor=false,deny=false,rejectReplay=false;
    const effects=new Map();
    const writes=()=>ui.events.filter(e=>e.owner==="dsh"&&e.method==="PATCH");
    ui.onDsh(async(req,send)=>{
      assert.equal(req.path,path);
      if(deny){await send({code:"STORE_OPERATION_FORBIDDEN"},403);return true}
      if(req.method==="GET"){
        assert.equal(req.operation,"getStoreOperationalAvailability");
        await send(availability);return true;
      }
      assert.equal(req.method,"PATCH");assert.equal(req.operation,"updateStoreOperationalAvailability");
      const command=req.body;
      assert.deepEqual(Object.keys(command).sort(),["expectedVersion","operationId","pausedUntil","preparationMinutes","reason","weekly"]);
      assert.deepEqual(command.weekly,availability.weekly);
      assert.equal(command.preparationMinutes,availability.preparationMinutes);
      const previous=effects.get(command.operationId);
      if(previous){
        assert.deepEqual(command,previous.command);
        if (rejectReplay) { await send({code:"STORE_AVAILABILITY_VERSION_CONFLICT"},409); return true; }
        await send({availability:previous.value,replay:true});return true;
      }
      assert.equal(command.expectedVersion,availability.version);
      const next={...availability,version:availability.version+1,reason:command.reason};
      if(command.pausedUntil===null)delete next.pausedUntil;
      else{assert.ok(Date.parse(command.pausedUntil)>Date.now());next.pausedUntil=command.pausedUntil}
      availability=next;effects.set(command.operationId,{command,value:next});
      if(lose){lose=false;await send({code:"OPERATION_RESULT_UNKNOWN"},503)}
      else await send({availability:wrongActor?{...next,actingActorId:"operator-other"}:next,replay:false});
      return true;
    });
    let page=await ui.page();
    ui.setSession(actor,["platform_policies"]);
    await navigate(page,route);
    await page.locator("#workspace-denied-title").waitFor();
    assert.equal(ui.events.filter(e=>e.owner==="dsh").length,0);
    await page.close();page=await ui.page();
    ui.setSession(actor,["operations"]);
    await navigate(page,route);
    const form=page.locator('section[aria-labelledby="store-pause-heading"] form');
    await form.waitFor();
    const minutes=page.locator("#store-pause-minutes"),reason=page.locator("#store-pause-reason"),save=form.locator('button[type="submit"]');
    assert.equal(await save.isDisabled(),true);
    await minutes.fill("15");await reason.fill("\u0085");
    assert.equal(await save.isDisabled(),true,"owner rejects whitespace-only pause reason");
    await reason.fill("\uFEFF");
    assert.equal(await save.isDisabled(),false,"owner accepts non-whitespace U+FEFF");
    await reason.fill("Synthetic temporary pause");
    lose=true;await save.click();
    await eventually(()=>availability.version===2,"pause did not dispatch");
    await eventually(async()=>await minutes.isDisabled()&&!(await save.isDisabled()),"lost receipt did not lock the draft");
    await page.reload({waitUntil:"domcontentloaded"});
    await form.waitFor();
    await eventually(async()=>await reason.isDisabled()&&!(await save.isDisabled()),"reload did not restore the original pause");
    rejectReplay=true; await save.click();
    await eventually(()=>writes().length===2,"reconciliation refusal not dispatched");
    await eventually(async()=>await reason.isDisabled()&&!(await save.isDisabled()),"refusal discarded the uncertain pause");
    rejectReplay=false; await save.click();
    await eventually(async()=>await minutes.count()===0&&await reason.isVisible()&&!(await reason.isDisabled()),"pause readback not reflected");
    assert.equal(writes().length,3);
    assert.deepEqual(writes()[0].body,writes()[1].body);
    assert.deepEqual(writes()[0].body,writes()[2].body);
    assert.equal(effects.size,1);
    await reason.fill("Synthetic resume");wrongActor=true;await save.click();
    await eventually(()=>availability.version===3,"resume not recorded");
    await eventually(async()=>await reason.isDisabled()&&!(await save.isDisabled()),"foreign actor receipt did not block confirmation");
    wrongActor=false;await save.click();
    await eventually(async()=>await minutes.isVisible(),"resume readback missing");
    assert.equal(availability.pausedUntil,undefined);
    assert.deepEqual(writes()[3].body,writes()[4].body);
    assert.equal(effects.size,2);
    await page.close();page=await ui.page();
    deny=true;await navigate(page,route);
    await page.locator("main [role=alert]").waitFor();
    assert.equal(await page.locator('section[aria-labelledby="store-pause-heading"] form').count(),0);
    assert.equal(writes().length,5);
    await page.close();
  });
});
