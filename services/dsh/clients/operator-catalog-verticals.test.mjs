import assert from "node:assert/strict";
import test from "node:test";
import { listOperatorCatalogVerticals, parseCatalogVerticalPage } from "./operator-catalog-verticals.ts";

const actor="operator-category";
const items=Array.from({length:20},(_,i)=>({id:"vertical-"+String(i).padStart(2,"0"),active:i!==0}));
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
