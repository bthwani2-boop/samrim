import assert from "node:assert/strict";
import { test } from "node:test";
import { eventually, navigate, principal, withOperatorBrowser } from "./operator-browser-fixture.mjs";

const directory = "/v1/operators/employees";
const path = "/hr/employees";
const employeeId = index => "00000000-0000-4000-8000-" + String(index).padStart(12, "0");
const records = Array.from({ length: 31 }, (_, index) => ({
  id: employeeId(index + 1), displayName: "Synthetic HR employee " + String(index + 1).padStart(2, "0"),
  department: "Synthetic HR department", jobTitle: "Synthetic HR job", startDate: "2026-01-01", endDate: null, version: 1,
}));
const ended = { ...records[0], id: employeeId(32), displayName: "Synthetic ended employee", endDate: "2026-02-01" };
const audit = { employeeId: records[0].id, registeredByActorId: "synthetic-registrar", recordedAt: "2026-01-01T12:00:00Z" };

test("Operator HR direct browser directory, detail and owner denial retain the complete projection contract", { timeout: 180000 }, async () => {
  await withOperatorBrowser(async ui => {
    const actor = principal("operator-synthetic-hr");
    const detail = directory + "/" + records[0].id, event = detail + "/registration-audit", history = detail + "/profile-changes";
    let listFailure, auditFailure, historyFailure, detailFailure, malformedPage = false;
    const read = (path, query = {}) => ({ method: "GET", path, query });
    ui.onDsh(async (request, send) => {
      const fail = async failure => { await send(failure[1], failure[0]); return true; };
      if (request.method !== "GET") return false;
      if (request.path === directory) {
        assert.equal(request.operation, "listCompanyEmployees");
        if (listFailure) return fail(listFailure);
        const q = request.query;
        const selected = q.endState === "HAS_END_DATE" ? [ended] : q.endState === "NO_END_DATE" ? records : [...records, ended];
        const remaining = selected.filter(item => item.id > (q.cursor ?? ""));
        const items = remaining.slice(0,30);
        await send(malformedPage ? {items:[ended],nextCursor:null} : {items,nextCursor:remaining.length > 30 ? items.at(-1).id : null});
        return true;
      }
      if (request.path === event) {
        assert.equal(request.operation, "getCompanyEmployeeRegistrationAudit");
        if (auditFailure) return fail(auditFailure);
        await send(audit); return true;
      }
      if (request.path === history) {
        assert.equal(request.operation, "listCompanyEmployeeProfileChanges");
        if (historyFailure) return fail(historyFailure);
        await send({items:[],nextBeforeVersion:null}); return true;
      }
      if (request.path === detail) {
        assert.equal(request.operation, "getCompanyEmployee");
        if (detailFailure) return fail(detailFailure);
        await send(records[0]); return true;
      }
      return false;
    });
    let page;
    const calls = () => ui.events.filter(e => e.owner === "dsh").map(({method,path,query}) => ({method,path,query}));
    let offset = 0;
    const checkCalls = expected => {
      assert.deepEqual(calls().slice(offset), expected);
      offset = calls().length;
    };
    async function open(route, selector) {
      await page?.close();
      page = await ui.page();
      await navigate(page, route);
      await page.locator(selector).first().waitFor();
    }
    async function noPrivate(route, selector = "main [role=alert]") {
      await open(route, selector);
      assert.doesNotMatch(await page.locator("body").innerText(), /Synthetic HR employee|Synthetic HR department|Synthetic ended employee|synthetic-registrar/);
      assert.equal(await page.locator('form[aria-labelledby="employee-registration-heading"]').count(), 0);
    }
    const form = () => page.locator('form[aria-labelledby="employee-registration-heading"]');
    await noPrivate(path,"#workspace-denied-title"); checkCalls([]);
    ui.setSession(actor,["merchant"]);
    await noPrivate(path,"#workspace-denied-title");
    await noPrivate(path + "/" + records[0].id,"#workspace-denied-title"); checkCalls([]);
    ui.setSession(actor,["hr"]);
    await open(path + "?endState=NO_END_DATE","#employees-heading");
    assert.match(await page.locator("main").innerText(),/Synthetic HR employee 01/);
    assert.match(await page.locator("main").innerText(),/Synthetic HR employee 30/);
    assert.doesNotMatch(await page.locator("main").innerText(),/Synthetic HR employee 31|Synthetic ended employee/);
    assert.equal(await form().count(),1);
    assert.equal(await page.locator('a[href="/hr/employees?endState=NO_END_DATE"]').getAttribute("aria-current"),"page");
    const next = path + "?cursor=" + employeeId(30) + "&endState=NO_END_DATE";
    await page.locator('a[href="' + next + '"]').waitFor();
    checkCalls([read(directory,{endState:"NO_END_DATE"})]);
    await open(next,"#employees-heading");
    assert.match(await page.locator("main").innerText(),/Synthetic HR employee 31/);
    assert.doesNotMatch(await page.locator("main").innerText(),/Synthetic HR employee 30|Synthetic ended employee/);
    assert.equal(await form().count(),0);
    await page.locator('a[href="/hr/employees?endState=NO_END_DATE"]').first().waitFor();
    await page.locator('a[href="/hr/employees?endState=HAS_END_DATE"]').waitFor();
    checkCalls([read(directory,{cursor:employeeId(30),endState:"NO_END_DATE"})]);
    await open(path+"?endState=HAS_END_DATE","#employees-heading");
    assert.match(await page.locator("main").innerText(),/Synthetic ended employee/);
    assert.doesNotMatch(await page.locator("main").innerText(),/Synthetic HR employee/);
    checkCalls([read(directory,{endState:"HAS_END_DATE"})]);
    for(const q of ["?cursor=bad","?endState=","?endState=ACTIVE","?endState=NO_END_DATE&endState=HAS_END_DATE","?unrecognized=1"]) {
      await noPrivate(path+q);checkCalls([]);
    }
    malformedPage = true;
    await noPrivate(path+"?endState=NO_END_DATE");checkCalls([read(directory,{endState:"NO_END_DATE"})]);malformedPage=false;
    listFailure=[503,{code:"EMPLOYEE_OWNER_UNAVAILABLE"}];
    await noPrivate(next);await page.locator('a[href="/hr/employees?endState=NO_END_DATE"]').waitFor();
    await noPrivate(path);await page.locator("main button").first().waitFor();
    listFailure=[403,{error:"FORBIDDEN"}];await noPrivate(next);
    await page.locator('a[href="/hr/employees?endState=NO_END_DATE"]').waitFor();
    listFailure=[403,{code:"EMPLOYEE_SCOPE_FORBIDDEN"}];await noPrivate(next);
    assert.equal(await page.locator('a[href="/hr/employees?endState=NO_END_DATE"]').count(),0);
    listFailure=null;
    checkCalls([read(directory,{cursor:employeeId(30),endState:"NO_END_DATE"}),read(directory),read(directory,{cursor:employeeId(30),endState:"NO_END_DATE"}),read(directory,{cursor:employeeId(30),endState:"NO_END_DATE"})]);
    const route=path+"/"+records[0].id;
    for (const query of ["?foreign=1", "?beforeVersion=1", "?beforeVersion=2&beforeVersion=3", "?beforeVersion=02", "?beforeVersion=9007199254740992"]) {
      await noPrivate(route + query);
      checkCalls([]);
    }
    await open(route + "?beforeVersion=2", "#employee-heading");
    checkCalls([read(event),read(history,{beforeVersion:"2"}),read(detail)]);
    await open(route,"#employee-heading");
    assert.match(await page.locator("main").innerText(),/Synthetic HR employee 01/);
    assert.match(await page.locator("main").innerText(),/synthetic-registrar/);
    checkCalls([read(event),read(history),read(detail)]);
    detailFailure=[403,{code:"EMPLOYEE_SCOPE_FORBIDDEN"}];await noPrivate(route);checkCalls([read(event),read(history),read(detail)]);detailFailure=null;
    historyFailure=[403,{code:"EMPLOYEE_SCOPE_FORBIDDEN"}];await noPrivate(route);checkCalls([read(event),read(history)]);historyFailure=null;
    auditFailure=[403,{code:"EMPLOYEE_SCOPE_FORBIDDEN"}];await noPrivate(route);checkCalls([read(event)]);
    for(const failure of [[404,{error:"EMPLOYEE_NOT_FOUND"}],[404,{code:"EMPLOYEE_NOT_FOUND"}]]) {
      auditFailure=failure;await open(route,"#employee-heading");
      assert.match(await page.locator("main").innerText(),/Synthetic HR employee 01/);
      assert.doesNotMatch(await page.locator("main").innerText(),/synthetic-registrar/);
      checkCalls([read(event),read(history),read(detail)]);
    }
    auditFailure=null;
    await noPrivate(path+"/invalid");checkCalls([]);
    // A different family cannot display the prior operator's pending data.
    ui.setSession(actor,["hr"]);await open(route,"#employee-heading");
    ui.setSession(principal("operator-replacement","12345678-1234-4234-8234-123456789abd"),["hr"]);
    await page.evaluate(()=>window.dispatchEvent(new Event("focus")));
    await page.locator("#employee-heading").waitFor({state:"hidden"});
    assert.equal(await page.getByText(records[0].displayName,{exact:true}).isVisible(),false);
    await page.close();
  });
});

test("Operator employee registration dispatches an owner grant, retains operation identity on a lost receipt and reads the employee", { timeout: 120000 }, async () => {
  await withOperatorBrowser(async ui => {
    const actor=principal("operator-synthetic-hr");
    const record={id:employeeId(90),displayName:"Synthetic new employee",department:"Synthetic department",jobTitle:"Synthetic role",startDate:"2026-01-01",endDate:null,version:1};
    let committed=null, attempts=0;
    ui.setSession(actor,["hr"]);
    ui.onDsh(async (request,send)=>{
      if(request.path===directory && request.method==="GET"){await send({items:[],nextCursor:null});return true}
      if(request.path===directory && request.method==="POST"){
        assert.equal(request.operation,"registerCompanyEmployee");
        const {operationId,...fields}=request.body;
        assert.deepEqual(fields,{displayName:record.displayName,department:record.department,jobTitle:record.jobTitle,startDate:record.startDate});
        assert.ok(typeof operationId==="string"&&operationId.length>0);
        if(committed) assert.deepEqual(request.body,committed,"retry must use the same logical operation and payload");
        else committed=request.body;
        attempts++;
        if(attempts===1){await send({code:"EMPLOYEE_OWNER_UNAVAILABLE"},503);return true}
        await send({id:record.id},200);return true;
      }
      if(request.path===directory+"/"+record.id+"/registration-audit"){await send({employeeId:record.id,registeredByActorId:actor.actorId,recordedAt:"2026-01-01T12:00:00Z"});return true}
      if(request.path===directory+"/"+record.id+"/profile-changes"){await send({items:[],nextBeforeVersion:null});return true}
      if(request.path===directory+"/"+record.id){assert.ok(committed);await send(record);return true}
      return false;
    });
    const page=await ui.page();await navigate(page,path);
    const form=page.locator('form[aria-labelledby="employee-registration-heading"]');
    await form.waitFor();
    for(const name of ["displayName","department","jobTitle","startDate"])await form.locator('input[name="'+name+'"]').fill(record[name]);
    await form.getByRole("button",{name:/./}).click();
    await eventually(()=>attempts===1,"registration not dispatched");
    await form.getByRole("alert").waitFor();
    await form.getByRole("button",{name:/./}).click();
    await page.waitForURL("**/hr/employees/"+record.id,{timeout:30000});
    await page.locator("#employee-heading").waitFor();
    assert.equal(await page.locator("#employee-heading").innerText(),record.displayName);
    assert.equal(attempts,2);
    await page.close();
  });
});

test("Operator employee correction preserves the exact versioned command after unknown and refused recovery", {timeout:120000}, async () => {
  await withOperatorBrowser(async ui => {
    const actor=principal("operator-synthetic-hr"), id=employeeId(91), target=directory+"/"+id;
    const before={displayName:"Synthetic original name",department:"Synthetic original department",jobTitle:"Synthetic original role"};
    const after={...before,department:"Synthetic corrected department"};
    let record={id,...before,startDate:"2026-01-01",endDate:null,version:1};
    const change={expectedVersion:1,profile:after,reason:"Synthetic profile correction"};
    const event={employeeId:id,version:2,changedByActorId:actor.actorId,recordedAt:"2026-01-01T12:00:00Z",reason:change.reason,before,after};
    let attempts=0, effects=0;
    ui.setSession(actor,["hr"]);
    ui.onDsh(async(request,send)=>{
      if(request.path===target+"/registration-audit"){await send({employeeId:id,registeredByActorId:actor.actorId,recordedAt:"2026-01-01T11:00:00Z"});return true}
      if(request.path===target+"/profile-changes"){await send({items:effects?[event]:[],nextBeforeVersion:null});return true}
      if(request.path!==target)return false;
      if(request.method==="GET"){await send(record);return true}
      assert.equal(request.method,"PATCH");assert.equal(request.operation,"changeCompanyEmployeeProfile");
      assert.deepEqual(request.body,change); attempts++;
      if(attempts===1){effects++;record={...record,...after,version:2};await send({code:"EMPLOYEE_PROFILE_UNCONFIRMED"},503);return true}
      if(attempts===2){await send({code:"EMPLOYEE_PROFILE_INVALID"},400);return true}
      await send(event);return true;
    });
    const page=await ui.page();await navigate(page,path+"/"+id);
    const form=page.locator('form[aria-labelledby="employee-profile-heading"]');
    await form.waitFor();
    await form.getByLabel("القسم",{exact:true}).fill(after.department);
    await form.getByLabel("سبب التصحيح").fill(change.reason);
    await form.getByRole("button").click();
    const retry=form.getByRole("button",{name:"إعادة تأكيد التصحيح نفسه"});
    await retry.waitFor(); assert.equal(attempts,1);
    assert.equal(await form.getByLabel("القسم",{exact:true}).getAttribute("readonly"),"");
    await retry.click();
    await eventually(()=>attempts===2,"refusal replay not dispatched");
    await eventually(async()=>await retry.isEnabled(),"original command not retained after refusal");
    assert.equal(await form.getByLabel("سبب التصحيح").getAttribute("readonly"),"");
    await retry.click();
    await form.getByRole("status").filter({hasText:"أكد DSH التصحيح"}).waitFor();
    assert.equal(attempts,3);assert.equal(effects,1);
    await form.getByRole("link",{name:"قراءة السجل من جديد"}).click();
    await page.getByRole("heading",{name:"تصحيح الملف الوظيفي — الإصدار 2"}).waitFor();
    assert.match(await page.locator('section[aria-labelledby="employee-profile-history"]').innerText(),/Synthetic corrected department/);
    assert.match(await page.locator("main").innerText(),/Synthetic corrected department/);
    await page.close();
  });
});
