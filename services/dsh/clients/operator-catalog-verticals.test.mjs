import assert from "node:assert/strict";
import test from "node:test";
import { changeOperatorCatalogVertical, listOperatorCatalogVerticals, parseCatalogVerticalPage, parseCatalogVerticalReceipt, prepareCatalogVerticalChange } from "./operator-catalog-verticals.ts";

const actor="operator-category";
const items=Array.from({length:20},(_,i)=>({id:"vertical-"+String(i).padStart(2,"0"),active:i!==0,version:i+1}));
const page={actorId:actor,items,nextCursor:items.at(-1).id};
test("private vertical pages strictly bind actor, order, cursor and active state",()=>{
  assert.deepEqual(parseCatalogVerticalPage(page,actor),page);
  assert.deepEqual(parseCatalogVerticalPage({actorId:actor,items:[]},actor),{actorId:actor,items:[]});
  for(const bad of [{...page,actorId:"other"},{...page,items:[items[0],items[0]]},{...page,items:[{id:"food",active:1}]},{...page,items:[{id:"food",active:true,storeCount:1}]},{...page,nextCursor:"other"},{...page,items:[...items,{id:"z",active:true}]}]) assert.equal(parseCatalogVerticalPage(bad,actor),undefined);
  assert.equal(parseCatalogVerticalPage(page,actor,items[0].id),undefined);
});
test("private vertical reads dispatch only canonical scope",async t=>{
  const fetch=t.mock.method(globalThis,"fetch",async (url,init)=>{
    assert.equal(String(url),"http://localhost:8080/v1/operators/verticals?after=food");
    assert.equal(init.method,"GET");
    return new Response(JSON.stringify(page),{headers:{"content-type":"application/json","cache-control":"no-store"}});
  });
  assert.deepEqual(await listOperatorCatalogVerticals("http://localhost:8080",actor,Buffer.alloc(32, 7).toString("base64url"),"food"),page);
  await assert.rejects(listOperatorCatalogVerticals("http://localhost:8080",actor,Buffer.alloc(32, 7).toString("base64url"),"."),{code:"INVALID_REQUEST"});
  assert.equal(fetch.mock.callCount(),1);
});


test("vertical change rejects malformed input and matches exact receipt", async t => {
  const input = {operationId:"vertical-op-1",expectedVersion:1,active:false,reason:"Reviewed"};
  const receipt = {actorId:actor,operationId:input.operationId,vertical:{id:"food",active:false,version:2},replay:false};
  assert.deepEqual(prepareCatalogVerticalChange("food",input),input);
  for(const bad of [{...input,expectedVersion:Number.MAX_SAFE_INTEGER},{...input,reason:" Reviewed"},{...input,active:1},{...input,extra:true}]) assert.equal(prepareCatalogVerticalChange("food",bad),undefined);
  assert.deepEqual(parseCatalogVerticalReceipt(receipt,actor,"food",input),receipt);
  for(const bad of [{...receipt,actorId:"other"},{...receipt,vertical:{...receipt.vertical,version:3}},{...receipt,vertical:{...receipt.vertical,active:true}}]) assert.equal(parseCatalogVerticalReceipt(bad,actor,"food",input),undefined);
  let response = receipt;
  const fetch = t.mock.method(globalThis,"fetch",async(url,init)=>{
    assert.equal(String(url),"http://localhost:8080/v1/operators/verticals/food");
    assert.equal(init.method,"PUT"); assert.deepEqual(JSON.parse(init.body),input);
    return new Response(JSON.stringify(response),{headers:{"content-type":"application/json","cache-control":"no-store"}});
  });
  const run = (command=input)=>changeOperatorCatalogVertical("http://localhost:8080",actor,"food",Buffer.alloc(32,7).toString("base64url"),command);
  assert.deepEqual(await run(),receipt);
  response={...receipt,vertical:{...receipt.vertical,version:3}};
  await assert.rejects(run(),{code:"OPERATION_RESULT_UNKNOWN"});
  await assert.rejects(run({...input,expectedVersion:-1}),{code:"INVALID_REQUEST"});
  assert.equal(fetch.mock.callCount(),2);
});
