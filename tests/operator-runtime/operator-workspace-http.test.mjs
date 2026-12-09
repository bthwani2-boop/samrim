import assert from "node:assert/strict";
import { test } from "node:test";
import { eventually, navigate, principal, withOperatorBrowser } from "./operator-browser-fixture.mjs";

test("Operator workspace and catalog admit only current owner projections and reconcile versioned commands", { timeout: 240000 }, async () => {
  await withOperatorBrowser(async ui => {
  const actor = principal();
  let dshAvailable = true, verticalPageIncomplete = false, verticalRevision = 3, lastPublicStoreQuery = null;
  const publicReads = [], categoryReads = [], verticalWrites = [], categoryWrites = [];
  const verticalItems = [{id:"grocery",active:true,version:1},...Array.from({length:19},(_,i)=>({id:"unpublished-"+String(i).padStart(2,"0"),active:true,version:1})),{id:"z-inactive",active:false,version:1}];
  const categoryItems = Array.from({length:21},(_,i)=>({id:"category-"+String(i+1).padStart(2,"0"),verticalId:"grocery",parentId:i?"category-01":null,name:"Synthetic category "+(i+1),active:i!==20,version:1}));
  const receipts = new Map();
  const marketStores = Array.from({ length: 12 }, (_, index) => ({
    id: index === 0 ? "market-sanaa" : "market-sanaa-" + String(index + 1),
    name: index === 0 ? "متجر الاختبار المنشور" : "متجر اختبار " + String(index + 1),
    cityId: "sanaa",
    verticalId: index < 8 ? "grocery" : "pharmacy",
    orderabilityStatus: index < 6 ? "OPEN_FOR_ORDERS" :
      index < 10 ? "PAUSED" : "CLOSED_BY_SCHEDULE",
    orderingAvailable: false,
  }));
  const marketVerticals = [
    { id: "grocery", storeCount: 8 },
    { id: "pharmacy", storeCount: 4 },
  ];

  function publicMarketResponse(route, requestUrl, send) {
    publicReads.push(route);
    if (!dshAvailable) return send(503, { error: "OWNER_UNAVAILABLE" });
    if (route === "/v1/public/cities") {
      return send(200, { items: ["sanaa"], revision: 3 });
    }
    if (route === "/v1/public/stores/market-sanaa") {
      return send(200, marketStores[0]);
    }
    if (route === "/v1/public/stores/market-sanaa/offers") {
      if (requestUrl.searchParams.get("q") !== "دقيق" || requestUrl.searchParams.get("limit") !== "20") {
        return send(400, { error: "INVALID_REQUEST" });
      }
      return send(200, { items: [{
        id: "offer-flour", storeId: "market-sanaa", variantId: "flour-sack",
        name: "دقيق الاختبار", priceYer: 1350, available: true,
      }], revision: 3 });
    }
    if (requestUrl.searchParams.get("city_id") !== "sanaa") {
      return send(400, { error: "INVALID_CITY" });
    }
    if (route === "/v1/public/offers") {
      const q = requestUrl.searchParams;
      assert.equal(q.get("q"), "دقيق");
      assert.equal(q.get("vertical_id"), "grocery");
      assert.equal(q.get("limit"), "20");
      const cursor = q.get("cursor");
      if (cursor && cursor !== "market-offers-next") return send(409, { error: "STALE_CURSOR" });
      const stores = cursor ? marketStores.slice(1, 2) : Array.from({ length: 20 }, (_, index) => ({ ...marketStores[0], offerIndex: index }));
      return send(200, { revision: 3, items: stores.map(store => ({
        storeName: store.name, cityId: store.cityId, verticalId: store.verticalId,
        offer: { id: "offer-" + store.id + (store.offerIndex === undefined ? "" : "-" + store.offerIndex), storeId: store.id, variantId: "flour-sack", name: "دقيق السوق", priceYer: 1350, available: true },
      })), ...(!cursor ? { nextCursor: "market-offers-next" } : {}) });
    }
    if (route === "/v1/public/stores") {
      const limit = Number(requestUrl.searchParams.get("limit") ?? "20");
      const cursor = requestUrl.searchParams.get("cursor");
      const start = cursor === "fixture-market-next" ? 10 : 0;
      if (cursor && cursor !== "fixture-market-next") return send(400, { error: "INVALID_CURSOR" });
      lastPublicStoreQuery = requestUrl.searchParams.get("q");
      const matches = marketStores.filter(store => !lastPublicStoreQuery || store.name.includes(lastPublicStoreQuery));
      const items = matches.slice(start, start + limit);
      return send(200, {
        items, revision: 3,
        ...(start + items.length < matches.length ? { nextCursor: "fixture-market-next" } : {}),
      });
    }
    if (route === "/v1/public/verticals") {
      const cursor = requestUrl.searchParams.get("cursor");
      if (cursor === "fixture-vertical-next" && verticalPageIncomplete) {
        return send(200, { items: marketVerticals.slice(1), revision: verticalRevision });
      }
      if (cursor) return send(400, { error: "INVALID_CURSOR" });
      return send(200, {
        items: verticalPageIncomplete
          ? [marketVerticals[0], ...Array.from(
            { length: Number(requestUrl.searchParams.get("limit") ?? "20") - 1 },
            (_, index) => ({ id: `grocery-extra-${String(index + 1).padStart(2, "0")}`, storeCount: 1 }),
          )]
          : marketVerticals,
        revision: verticalRevision,
        ...(verticalPageIncomplete ? { nextCursor: "fixture-vertical-next" } : {}),
      });
    }
    return send(404, { error: "NOT_FOUND" });
  }


    ui.onDsh(async (req,send) => {
      const url = new URL("http://dsh.bthwani.localhost:3212"+req.path+"?"+new URLSearchParams(req.query));
      if(req.path.startsWith("/v1/public/")){
        assert.equal(req.method,"GET");
        assert.equal(req.operation,undefined);
        await publicMarketResponse(req.path,url,(status,data)=>send(data,status)); return true;
      }
      const root="/v1/operators/verticals";
      const category=req.path.includes("/categories");
      const items=category?categoryItems:verticalItems;
      const key=category?"category":"vertical";
      if(req.method==="GET" && [root,root+"/grocery/categories"].includes(req.path)){
        assert.equal(req.operation,category?"listOperatorCatalogCategories":"listOperatorCatalogVerticals");
        if(category)categoryReads.push(req.query);
        const remaining=items.filter(item=>item.id>(req.query.after??"")), rows=remaining.slice(0,20);
        await send({actorId:actor.actorId,...(category?{verticalId:"grocery"}:{}),items:rows,...(remaining.length>20?{nextCursor:rows.at(-1).id}:{})});return true;
      }
      if(req.method==="PUT" && [root+"/grocery",root+"/grocery/categories/category-01"].includes(req.path)){
        assert.equal(req.operation,category?"changeOperatorCatalogCategory":"changeOperatorCatalogVertical");
        const command=req.body, writes=category?categoryWrites:verticalWrites;
        writes.push(command);
        assert.equal(typeof command.operationId,"string");
        const receiptKey=key+":"+command.operationId, prior=receipts.get(receiptKey);
        if(prior){assert.deepEqual(command,prior.command);await send({...prior.receipt,replay:true});return true;}
        assert.equal(command.expectedVersion,items[0].version);
        assert.equal(command.reason,"Reviewed");
        items[0]={...items[0],active:command.active,version:command.expectedVersion+1,...(category?{name:command.name,parentId:command.parentId}:{})};
        const receipt={actorId:actor.actorId,operationId:command.operationId,[key]:items[0],replay:false};
        receipts.set(receiptKey,{command,receipt});
        await send({code:"OPERATION_RESULT_UNKNOWN"},503);return true;
      }
      return false;
    });
    let page;
    const open=async(route,selector)=>{
      await page?.close();page=await ui.page();await navigate(page,route);
      await page.locator(selector).first().waitFor();
      return page;
    };
    const dashboard="main[aria-labelledby=operator-home-title]";
    const market="/workspace?city=sanaa";
    const total='[data-testid="market-published-total"]';
    const counts=async()=>{
      assert.equal(await page.getByTestId("market-page-open").innerText(),"6");
      assert.equal(await page.getByTestId("market-page-paused").innerText(),"4");
      assert.ok(await page.getByTestId("market-page-scope").isVisible());
    };
    ui.setSession(actor,["operations"]);
    await open(market,dashboard);
    assert.equal(publicReads.length,0);
    assert.equal(await page.locator(dashboard+' a[href="/finance"]').count(),0);
    ui.setSession(actor,["operations","merchant","marketing","hr"]);
    await open("/workspace",dashboard);
    for(const href of ["/operations","/captains","/merchants","/marketing","/hr"])assert.equal(await page.locator(dashboard+' a[href="'+href+'"]').count(),1,href);
    for(const href of ["/finance","/access","/policies","/studio","/customers","/notifications"])assert.equal(await page.locator(dashboard+' a[href="'+href+'"]').count(),0,href);
    await open(market,total);assert.equal(await page.locator(total).innerText(),"12");await counts();
    assert.ok(await page.getByText(marketStores[0].name,{exact:true}).isVisible());
    verticalPageIncomplete=true;
    await open(market,total);assert.doesNotMatch(await page.locator(total).innerText(),/^\d+$/);await counts();
    verticalPageIncomplete=false;verticalRevision=4;
    await open(market,total);assert.equal(await page.locator(total).innerText(),"12");await counts();
    verticalRevision=3;
    const beforeInvalid=publicReads.length;
    await open("/workspace?city=..%2Faccess",'[role="alert"]');assert.equal(publicReads.length,beforeInvalid);
    dshAvailable=false;
    await open(market,total);assert.doesNotMatch(await page.locator(total).innerText(),/^\d+$/);
    assert.equal(await page.getByTestId("market-page-open").count(),0);
    assert.equal(await page.getByText(marketStores[0].name,{exact:true}).count(),0);
    dshAvailable=true;
    ui.setSession(actor,["operations","catalog"]);
    await open(market,total);
    assert.ok(await page.locator('a[href="/catalog/categories?city=sanaa"]').count());
    assert.equal(await page.locator('a[href="/merchants/public-stores?city=sanaa"]').count(),0);
    await open("/catalog/products","#operator-public-market-heading");
    await open("/catalog/products?city=sanaa",'a[href="/catalog/products?store=market-sanaa"]');
    await open("/catalog/products?city=sanaa&storeQ="+encodeURIComponent(marketStores[0].name),'a[href="/catalog/products?store=market-sanaa"]');
    assert.equal(lastPublicStoreQuery,marketStores[0].name);
    assert.equal(await page.locator('a[href="/catalog/products?store=market-sanaa-2"]').count(),0);
    verticalPageIncomplete=true;
    await open("/catalog/categories?city=sanaa",'a[href*="cursor=fixture-vertical-next"]');
    await open("/catalog/categories?city=sanaa&cursor=fixture-vertical-next","#catalog-categories-title");
    await page.getByText("pharmacy",{exact:true}).first().waitFor();
    verticalPageIncomplete=false;
    const registry="/catalog/categories", taxonomy=registry+"?vertical=grocery";
    await open(registry,"#vertical-id");
    assert.ok(await page.locator('a[href*="verticalAfter=unpublished-18"]').count());
    await open(registry+"?verticalAfter=unpublished-18","#vertical-id");
    await page.getByText("z-inactive",{exact:true}).first().waitFor();
    assert.equal(await page.locator('a[href="/catalog/categories?vertical=grocery"]').count(),0);
    await open(registry,"#vertical-id");
    await page.locator("tr").filter({hasText:"grocery"}).getByRole("button").click();
    await page.locator('main input[type="checkbox"]').uncheck();
    await page.locator("#vertical-reason").fill("Reviewed");
    await page.locator("main").getByRole("button",{name:"حفظ المجال لدى DSH",exact:true}).click();
    await page.locator("main").getByRole("alert").filter({hasText:"لم تتأكد العملية السابقة. احتفظ بالأمر الأصلي وأعد إرساله دون تغيير."}).waitFor();
    assert.equal(verticalWrites.length,1);
    await page.locator("main").getByRole("button",{name:"إعادة نفس العملية للتحقق",exact:true}).click();
    await page.locator("main").getByRole("status").filter({hasText:"أكد DSH حفظ المجال «grocery» بالإصدار 2."}).waitFor();
    assert.equal(verticalItems[0].version,2);assert.equal(verticalItems[0].active,false);
    assert.deepEqual(verticalWrites[0],verticalWrites[1]);assert.equal(verticalWrites.length,2);
    await open(taxonomy,"#category-id");
    assert.ok(await page.locator('a[href*="after=category-20"]').count());
    await open(taxonomy+"&after=category-20","#category-id");
    await page.getByText("Synthetic category 21",{exact:true}).waitFor();
    await open(taxonomy,"#category-id");
    await page.locator("tr").filter({hasText:"category-01"}).filter({has:page.getByText("Synthetic category 1",{exact:true})}).getByRole("button").click();
    await page.locator("#category-name").fill("Reviewed category");
    await page.locator("#category-reason").fill("Reviewed");
    await page.locator("main").getByRole("button",{name:"حفظ التصنيف لدى DSH",exact:true}).click();
    await page.locator("main").getByRole("alert").filter({hasText:"لم تتأكد العملية السابقة. احتفظ بالأمر الأصلي وأعد إرساله دون تغيير."}).waitFor();
    assert.equal(categoryWrites.length,1);
    await page.locator("main").getByRole("button",{name:"إعادة نفس العملية للتحقق",exact:true}).click();
    await page.locator("main").getByRole("status").filter({hasText:"أكد DSH حفظ «Reviewed category» بالإصدار 2."}).waitFor();
    assert.equal(categoryItems[0].version,2);assert.deepEqual(categoryWrites[0],categoryWrites[1]);assert.equal(categoryWrites.length,2);
    await open(taxonomy,"#category-id");await page.getByText("Reviewed category",{exact:true}).waitFor();
    const beforeReads=publicReads.length, beforePrivate=categoryReads.length;
    for(const route of ["/catalog/products?city=sanaa&store=market-sanaa","/catalog/products?city=sanaa&city=aden","/catalog/products?city=sanaa&storeCursor=.","/catalog/products?storeQ=tea","/catalog/categories?city=sanaa&q=tea","/catalog/categories?city=sanaa&vertical=grocery","/catalog/categories?cursor=fixture-vertical-next","/catalog/categories?city=sanaa&cursor=.",taxonomy+"&after=."]){
      await open(route,'main [role="alert"]');
    }
    assert.equal(publicReads.length,beforeReads);assert.equal(categoryReads.length,beforePrivate);
    const product="/catalog/products?store=market-sanaa&q=%D8%AF%D9%82%D9%8A%D9%82";
    const marketplace="/catalog/products?mode=marketplace&city=sanaa&vertical=grocery&q=%D8%AF%D9%82%D9%8A%D9%82";
    await open(product,"#operator-catalog-title");await page.getByText("offer-flour",{exact:true}).waitFor();
    await open(marketplace,'a[href*="cursor=market-offers-next"]');
    await open(marketplace+"&cursor=market-offers-next","#operator-catalog-title");await page.getByText("offer-market-sanaa-2",{exact:true}).waitFor();
    await open(marketplace+"&cursor=expired",'main [role="alert"]');
    dshAvailable=false;await open(product,'main [role="alert"]');assert.equal(await page.getByText("offer-flour",{exact:true}).count(),0);
    dshAvailable=true;
    ui.setSession(actor,["operations"]);
    const beforeRevocation=publicReads.length;
    await open(product,"#workspace-denied-title");
    await open(taxonomy,"#workspace-denied-title");
    assert.equal(publicReads.length,beforeRevocation);
    assert.equal(categoryWrites.length,2);assert.equal(verticalWrites.length,2);
    await page.close();
  });
});

test("Operator authority review and session settlement remain bound to the admitted family", { timeout: 120000 }, async () => {
  await withOperatorBrowser(async ui => {
    const actor=principal(), target="synthetic-target";
    const {familyId,...session}=actor;
    const writes=[], reviews=[];
    let revision=null, reviewStatus=200, logoutStatus=503, renewal=false, renewals=0, deletes=0;
    ui.onIdentity(async(req,send)=>{
      const current="/v1/browser/sessions/current";
      if(req.path===current&&req.method==="GET"&&renewal){
        await send({enabled:true,session:null,familyId:null,renewalRequired:true});return true;
      }
      if(req.path==="/v1/browser/sessions/refresh"&&req.method==="POST"){
        renewals++;renewal=false;ui.setSession(actor,["operations"],true);
        await send({enabled:true,session,familyId,renewalRequired:false});return true;
      }
      if(req.path===current&&req.method==="DELETE"){
        deletes++;assert.equal(req.headers["x-session-context"],"operator:"+actor.actorId+":"+familyId);
        if(logoutStatus===503){await send({error:"OWNER_UNAVAILABLE"},503);return true;}
        ui.setSession(null);await send(null,204);return true;
      }
      const match=req.path.match(/^\/v1\/browser\/operators\/([^/]+)\/permissions(?:\/operations)?$/);
      if(!match)return false;
      const id=match[1];
      assert.equal(req.headers["x-session-context"],"operator:"+actor.actorId+":"+familyId);
      if(req.method==="GET"){
        reviews.push(id);
        if(reviewStatus!==200){await send({error:reviewStatus===403?"FORBIDDEN":reviewStatus===404?"NOT_FOUND":"OWNER_UNAVAILABLE"},reviewStatus);return true;}
        await send({targetActorId:id,permissions:id===target?(revision?[revision]:[]):[{permission:"operations",state:"ACTIVE",version:1}]});return true;
      }
      assert.equal(req.method,"PATCH");assert.equal(id,target);assert.ok(req.path.endsWith("/operations"));
      writes.push(req.body);
      if(!revision){
        assert.equal(req.body.expectedVersion,0);assert.equal(req.body.state,"ACTIVE");
        revision={permission:"operations",state:"ACTIVE",version:1};
        await send({error:"OPERATION_RESULT_UNKNOWN"},503);return true;
      }
      assert.deepEqual(req.body,writes[0]);
      await send({targetActorId:target,...revision});return true;
    });
    let page;
    const open=async(route,selector)=>{await page?.close();page=await ui.page();await navigate(page,route);await page.locator(selector).first().waitFor();};
    const route="/access/operators/"+target;
    ui.setSession(actor,["operations"],false);
    await open(route,"#workspace-denied-title");assert.equal(reviews.length,0);
    ui.setSession(actor,["operations"],true);
    for(const status of [403,404,503]){
      reviewStatus=status;
      await open(route,status===403?"#workspace-denied-title":'main [role="alert"]');
      assert.equal(await page.locator("#operator-permission-change-heading").count(),0);
    }
    reviewStatus=200;
    await open("/access/operators/"+actor.actorId,"main bdi");
    assert.equal(await page.locator("#operator-permission-change-heading").count(),0);
    await open(route,"#operator-permission-change-heading");
    await page.locator("#operator-permission-change-reason").fill("Reviewed synthetic permission");
    const form=page.locator('section[aria-labelledby="operator-permission-change-heading"]');
    await form.locator('button[type="submit"]').click();
    await form.getByRole("alert").filter({hasText:"تعذّر تأكيد الحفظ. أعد التحقق من الطلب نفسه قبل إجراء تعديل جديد."}).waitFor();
    assert.equal(writes.length,1);
    assert.ok(await page.locator("#operator-permission-change-reason").isDisabled());
    await page.reload();
    await form.getByRole("alert").filter({hasText:"تعذّر تأكيد الحفظ. أعد التحقق من الطلب نفسه قبل إجراء تعديل جديد."}).waitFor();
    assert.ok(await page.locator("#operator-permission-change-reason").isDisabled());
    assert.equal(await page.locator("#operator-permission-change-reason").inputValue(), "Reviewed synthetic permission");
    assert.equal(writes.length,1);
    await form.locator('button[type="submit"]').click();
    await eventually(()=>writes.length===2,"permission replay missing");
    await eventually(()=>reviews.filter(x=>x===target).length>=5,"permission readback missing");
    assert.deepEqual(writes[0],writes[1]);
    await page.close();page=null;
    ui.setSession(null);renewal=true;
    await open("/workspace","#operator-home-title");assert.equal(renewals,1);
    const logout=page.locator("aside").getByRole("button",{name:"\u062a\u0633\u062c\u064a\u0644 \u0627\u0644\u062e\u0631\u0648\u062c"});
    await logout.click();
    await eventually(()=>deletes===1,"logout not sent");
    assert.equal(await page.locator("#operator-home-title").count(),0);
    logoutStatus=204;
    await page.locator("main button").click();
    await page.waitForURL("**/");
    await page.locator("#operator-passkey-sign-in").waitFor();
    assert.equal(deletes,2);
    await open("/operations","#workspace-denied-title");
    assert.equal(writes.length,2);
    await page.close();
  });
});

test("Operator definitive session refusal removes the workspace until a fresh document", {timeout:120000},async()=>{
  await withOperatorBrowser(async ui=>{
    const actor=principal();
    ui.setSession(actor,["operations"]);
    let denied=false, refused=0;
    ui.onIdentity(async(req,send)=>{
      if(req.path!=="/v1/browser/operators/me/access"||!denied)return false;
      assert.equal(req.headers["x-session-context"],"operator:"+actor.actorId+":"+actor.familyId);
      refused++;await send({error:"UNAUTHORIZED"},401);return true;
    });
    const page=await ui.page();
    await navigate(page,"/workspace");await page.locator("#operator-home-title").waitFor();
    denied=true;
    await page.evaluate(()=>{window.dispatchEvent(new Event("blur"));window.dispatchEvent(new Event("focus"));});
    await eventually(()=>refused===1,"Identity denial was not observed");
    await eventually(async()=>await page.locator("#operator-home-title").count()===0&&await page.locator("aside").count()===0,"denied workspace still mounted");
    denied=false;
    const before=ui.events.length;
    await page.evaluate(()=>{window.dispatchEvent(new Event("blur"));window.dispatchEvent(new Event("focus"));});
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    assert.equal(ui.events.length,before,"terminal document restarted owner access");
    assert.equal(await page.locator("#operator-home-title").count(),0);
    await navigate(page,"/workspace");await page.locator("#operator-home-title").waitFor();
    await page.close();
  });
});

test("Operator owner projection remains concealed until the fresh read and final family proof", {timeout:120000},async()=>{
  await withOperatorBrowser(async ui=>{
    const actor=principal(), route="/operations/store-availability?storeId=store-a";
    const old={storeId:"store-a",timezone:"Asia/Aden",weekly:[{weekday:1,opens:540,closes:720}],preparationMinutes:15,version:1,actingActorId:actor.actorId,reason:"Synthetic prior projection"};
    const latest={...old,version:2,reason:"Synthetic fresh projection"};
    let refresh=false,readWaiting=false,proofWaiting=false,holdProof=false;
    let finishRead,finishProof;
    const readGate=new Promise(resolve=>{finishRead=resolve});
    const proofGate=new Promise(resolve=>{finishProof=resolve});
    ui.setSession(actor,["operations"]);
    ui.onDsh(async(req,send)=>{
      if(req.path!=="/v1/stores/store-a/availability"||req.method!=="GET")return false;
      if(!refresh){await send(old);return true}
      readWaiting=true;await readGate;holdProof=true;await send(latest);return true;
    });
    ui.onIdentity(async(req,send)=>{
      if(!holdProof||req.path!=="/v1/browser/operators/me/access")return false;
      proofWaiting=true;await proofGate;const {familyId,...session}=actor;
      await send({session,familyId,grants:["operations"],originalOperator:false});return true;
    });
    const page=await ui.page();
    try{
      await navigate(page,route);
      const prior=page.getByText("Synthetic prior projection",{exact:false});
      const current=page.getByText("Synthetic fresh projection",{exact:false});
      const form=page.locator('section[aria-labelledby="store-pause-heading"]');
      await prior.waitFor();await form.waitFor();
      refresh=true;
      await page.evaluate(()=>{window.dispatchEvent(new Event("blur"));window.dispatchEvent(new Event("focus"));});
      await eventually(()=>readWaiting,"fresh owner read did not start");
      assert.equal(await prior.isVisible(),false,"old data visible while fresh owner read is pending");
      assert.equal(await form.isVisible(),false,"old mutation controls visible while owner read is pending");
      assert.equal(await current.isVisible(),false);
      finishRead();
      await eventually(()=>proofWaiting,"final family proof did not start");
      assert.equal(await prior.isVisible(),false);
      assert.equal(await current.isVisible(),false,"fresh data visible before final family proof");
      finishProof();
      await current.waitFor();await form.waitFor();
      assert.equal(await prior.isVisible(),false);
    }finally{finishRead();finishProof();await page.close()}
  });
});


test("Catalog operation-identity reuse preserves the original command across reload and retry", { timeout: 120000 }, async () => {
  await withOperatorBrowser(async ui => {
    const actor = principal(), vertical = "fixture-vertical", category = "fixture-category";
    const root = "/v1/operators/verticals";
    const writes = [];
    ui.onDsh(async (req, send) => {
      const categoryPath = root + "/" + vertical + "/categories";
      if (req.method === "GET" && req.path === root) {
        assert.equal(req.operation, "listOperatorCatalogVerticals");
        await send({ actorId: actor.actorId, items: [{ id: vertical, active: true, version: 1 }] });
        return true;
      }
      if (req.method === "GET" && req.path === categoryPath) {
        assert.equal(req.operation, "listOperatorCatalogCategories");
        await send({ actorId: actor.actorId, verticalId: vertical, items: [{ id: category, verticalId: vertical, parentId: null, name: "Fixture", active: true, version: 1 }] });
        return true;
      }
      if (req.method === "PUT" && [root + "/" + vertical, categoryPath + "/" + category].includes(req.path)) {
        assert.equal(req.operation, req.path === categoryPath + "/" + category ? "changeOperatorCatalogCategory" : "changeOperatorCatalogVertical");
        writes.push({ path: req.path, body: req.body });
        await send({ code: "IDEMPOTENCY_KEY_REUSED" }, 409);
        return true;
      }
      return false;
    });
    ui.setSession(actor, ["catalog"]);
    const page = await ui.page();
    try {
      for (const scope of ["vertical", "category"]) {
        const isCategory = scope === "category";
        await navigate(page, "/catalog/categories" + (isCategory ? "?vertical=" + vertical : ""));
        const main = page.locator("main");
        const reason = main.locator("#" + scope + "-reason");
        await reason.waitFor();
        await main.locator("tr").filter({ hasText: isCategory ? category : vertical }).getByRole("button").click();
        await reason.fill("Reviewed");
        const count = writes.length;
        const retry = main.getByRole("button", { name: "إعادة نفس العملية للتحقق" });
        await main.getByRole("button",{name:isCategory?"حفظ التصنيف لدى DSH":"حفظ المجال لدى DSH",exact:true}).click();
        await main.getByRole("alert").filter({hasText:"لم تتأكد العملية السابقة. احتفظ بالأمر الأصلي وأعد إرساله دون تغيير."}).waitFor();
        assert.ok(await retry.isVisible());
        assert.equal(await reason.count(), 0);
        const key = "bthwani:catalog-" + scope + ":pending:" + JSON.stringify(isCategory ? [actor.actorId, vertical] : [actor.actorId]);
        const original = await page.evaluate(key => window.sessionStorage.getItem(key), key);
        assert.ok(original);
        assert.equal(writes.length, count + 1);
        assert.deepEqual(JSON.parse(original).change, writes[count].body);
        await page.reload({ waitUntil: "domcontentloaded" });
        await retry.waitFor();
        await retry.click();
        await main.getByRole("alert").filter({hasText:"لم تتأكد العملية السابقة. احتفظ بالأمر الأصلي وأعد إرساله دون تغيير."}).waitFor();
        assert.equal(writes.length, count + 2);
        assert.deepEqual(writes[count + 1], writes[count]);
        assert.equal(await page.evaluate(key => window.sessionStorage.getItem(key), key), original);
        assert.ok(await retry.isVisible());
      }
    } finally { await page.close(); }
  });
});

test("Operator conceals the entire projection at the shorter final Identity expiry", {timeout:120000},async()=>{
  await withOperatorBrowser(async ui=>{
    const actor=principal(), route="/operations/store-availability?storeId=store-a";
    const value={storeId:"store-a",timezone:"Asia/Aden",weekly:[{weekday:1,opens:540,closes:720}],preparationMinutes:15,version:1,actingActorId:actor.actorId,reason:"Synthetic expiring projection"};
    let loaded=false, shortened=false, renewing=false, expiry=0;
    let release;
    const gate=new Promise(resolve=>{release=resolve});
    ui.setSession(actor,["operations"]);
    ui.onDsh(async(req,send)=>{
      if(req.path!=="/v1/stores/store-a/availability"||req.method!=="GET")return false;
      loaded=true;await send(value);return true;
    });
    ui.onIdentity(async(req,send)=>{
      if(loaded&&!shortened&&req.path==="/v1/browser/operators/me/access"){
        shortened=true;expiry=Date.now()+5000;
        const {familyId,...session}=actor;
        await send({session:{...session,sessionExpiresAt:new Date(expiry).toISOString()},familyId,grants:["operations"],originalOperator:false});return true;
      }
      if(shortened&&req.path==="/v1/browser/sessions/current"&&req.method==="GET"){
        renewing=true;await gate;
      }
      return false;
    });
    const page=await ui.page();
    try{
      await navigate(page,route);
      const text=page.getByText("Synthetic expiring projection",{exact:false});
      const form=page.locator('section[aria-labelledby="store-pause-heading"]');
      await text.waitFor();await form.waitFor();
      assert.ok(shortened&&Date.now()<expiry);
      await eventually(async()=>!(await text.isVisible())&&!(await form.isVisible()),"expired owner projection or controls remain visible");
      assert.ok(Date.now()>=expiry-100,"projection was concealed before its admitted deadline");
      // The document shell may remove or conceal the route. Either way, a retained form must be inert through its actual ancestor.
      if(await form.count())assert.equal(await form.evaluate(el=>Boolean(el.closest("[inert]"))),true);
      release();
      // Foreground renewal or a fresh activation may obtain new evidence,
      // but the expired generation must not be used to reopen controls.
      if(renewing)await eventually(async()=>await form.isVisible(),"fresh projection did not restore");
    }finally{release();await page.close()}
  });
});
