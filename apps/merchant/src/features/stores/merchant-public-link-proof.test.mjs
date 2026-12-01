import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { getMerchantStoreProfile } from "@bthwani/dsh";
import { verifyMerchantPublicLink } from "./merchant-public-link-proof.ts";

test("public link requires public visibility and owned publication", async t=>{
  const storeId="store-a",actorId="merchant-a",customerOrigin="https://customer.example";
  const profile={storeId,actorId,name:"Store",description:"",version:1,published:true};
  let mode="ok"; const calls=[];
  const server=createServer((req,res)=>{
    const pub=req.url.includes("/public/");
    calls.push([req.url,req.headers.authorization]);
    res.writeHead(pub&&mode==="withdrawn"?404:!pub&&mode==="denied"?403:200,{"Content-Type":"application/json","Cache-Control":"no-store"});
    res.end(JSON.stringify(pub?mode==="withdrawn"?{error:"NOT_FOUND"}:{id:storeId,name:"Store",cityId:"sanaa",verticalId:"grocery",orderabilityStatus:"CLOSED_BY_SCHEDULE",orderingAvailable:false}:mode==="denied"?{code:"STORE_OPERATION_FORBIDDEN"}:{...profile,published:mode!=="unpublished",actorId:mode==="foreign"?"other":actorId}));
  });
  await new Promise(r=>server.listen(0,"127.0.0.1",r));
  t.after(()=>new Promise(r=>{server.closeAllConnections();server.close(r);}));
  const dshOrigin=`http://127.0.0.1:${server.address().port}`,input={storeId,actorId,customerOrigin,dshOrigin};
  const read=(id,actor,s)=>getMerchantStoreProfile(dshOrigin,id,actor,"fixture-bearer",s);
  const verify=(over={})=>verifyMerchantPublicLink({...input,...over},read,new AbortController().signal);
  assert.equal(await verify(),`${customerOrigin}/storefront/store-a`);
  assert.deepEqual(calls,[["/v1/public/stores/store-a",undefined],["/v1/stores/store-a/profile","Bearer fixture-bearer"]]);
  for(const next of ["denied","foreign","unpublished","withdrawn"]){mode=next;await assert.rejects(verify());}
  const before=calls.length;
  await assert.rejects(verify({customerOrigin:"javascript:alert(1)"}));
  assert.equal(calls.length,before);
  await assert.rejects(verify({actorId:""}));
  assert.equal(calls.length,before);
  mode="ok";const c=new AbortController();
  await assert.rejects(verifyMerchantPublicLink(input,async()=>{c.abort();return profile;},c.signal),{name:"AbortError"});
  const after=calls.length;
  await assert.rejects(verifyMerchantPublicLink(input,read,c.signal),{name:"AbortError"});
  assert.equal(calls.length,after);
});