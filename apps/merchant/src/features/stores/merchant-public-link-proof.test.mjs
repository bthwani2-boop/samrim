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
  const read=async (id,actor,s)=>({value:await getMerchantStoreProfile(dshOrigin,id,actor,Buffer.alloc(32, 7).toString("base64url"),s)});
  const verify=(over={})=>verifyMerchantPublicLink({...input,...over},read,new AbortController().signal);
  assert.equal((await verify()).value,`${customerOrigin}/storefront/store-a`);
  assert.deepEqual(calls,[["/v1/public/stores/store-a",undefined],["/v1/stores/store-a/profile","Bearer " + Buffer.alloc(32, 7).toString("base64url")]]);
  const canonical = "http://customer.bthwani.localhost:8081";
  assert.equal((await verify({customerOrigin:canonical})).value, canonical + "/storefront/store-a");
  assert.deepEqual(calls.slice(-2), calls.slice(0, 2));
  for(const next of ["denied","foreign","unpublished","withdrawn"]){mode=next;await assert.rejects(verify());}
  const before=calls.length;
  await assert.rejects(verify({customerOrigin:"javascript:alert(1)"}));
  assert.equal(calls.length,before);
  await assert.rejects(verify({actorId:""}));
  assert.equal(calls.length,before);
  mode="ok";const c=new AbortController();
  await assert.rejects(verifyMerchantPublicLink(input,async()=>{c.abort();return {value:profile};},c.signal),{name:"AbortError"});
  const after=calls.length;
  await assert.rejects(verifyMerchantPublicLink(input,read,c.signal),{name:"AbortError"});
  assert.equal(calls.length,after);
});

test("offer links require public visibility of the exact Store Offer and current Merchant scope", async t => {
  const storeId = "store-a", actorId = "merchant-a";
  const customerOrigin = "https://customer.example";
  const offer = { id: "offer-a", variantId: "variant-a" };
  const profile = { storeId, actorId, name: "Store", description: "", version: 1, published: true };
  const calls = [];
  let mode = "visible";
  const server = createServer((req, res) => {
    const publicRead = req.url.startsWith("/v1/public/");
    calls.push([req.url, req.headers.authorization]);
    const status = publicRead && mode === "withdrawn" ? 404 : !publicRead && mode === "revoked" ? 403 : 200;
    const result = status === 404 ? { error: "NOT_FOUND" }
      : status === 403 ? { code: "STORE_OPERATION_FORBIDDEN" }
      : publicRead ? {
        ...offer, name: "Product", available: true, priceYer: 100,
        storeId: mode === "foreign" ? "store-b" : storeId,
        variantId: mode === "changed-variant" ? "variant-b" : offer.variantId,
      } : profile;
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(result));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const dshOrigin = `http://127.0.0.1:${server.address().port}`;
  const input = { storeId, actorId, offer, customerOrigin, dshOrigin };
  const read = async (id, actor, signal) => ({value:await getMerchantStoreProfile(dshOrigin, id, actor, Buffer.alloc(32, 7).toString("base64url"), signal)});
  const verify = () => verifyMerchantPublicLink(input, read, new AbortController().signal);
  assert.equal((await verify()).value, `${customerOrigin}/storefront/store-a?offer=offer-a`);
  assert.deepEqual(calls, [
    ["/v1/public/stores/store-a/offers/offer-a", undefined],
    ["/v1/stores/store-a/profile", "Bearer " + Buffer.alloc(32, 7).toString("base64url")],
  ]);
  const canonical = "http://customer.bthwani.localhost:8081";
  assert.equal((await verifyMerchantPublicLink({...input, customerOrigin: canonical}, read, new AbortController().signal)).value,
    canonical + "/storefront/store-a?offer=offer-a");
  assert.deepEqual(calls.slice(-2), calls.slice(0, 2));
  for (const rejected of ["withdrawn", "foreign", "changed-variant"]) {
    mode = rejected;
    const before = calls.length;
    await assert.rejects(verify());
    assert.equal(calls.length, before + 1);
  }
  mode = "revoked";
  await assert.rejects(verify());
  assert.deepEqual(calls.at(-1), ["/v1/stores/store-a/profile", "Bearer " + Buffer.alloc(32, 7).toString("base64url")]);
});

test("public and private observations cannot be spliced by mutating the original target", async t => {
  const dshOrigin = "http://127.0.0.1:3212";
  const input = { actorId: "merchant-a", storeId: "store-a", customerOrigin: "https://customer.example", dshOrigin };
  const signal = new AbortController().signal;
  const calls = [];
  t.mock.method(globalThis, "fetch", async raw => {
    calls.push(String(raw));
    input.storeId = "store-b";
    input.actorId = "merchant-b";
    input.customerOrigin = "https://changed.example";
    return Response.json({ id: "store-a", name: "Store", cityId: "sanaa", verticalId: "grocery", orderabilityStatus: "CLOSED_BY_SCHEDULE", orderingAvailable: false }, { headers: { "Cache-Control": "no-store" } });
  });
  await assert.rejects(verifyMerchantPublicLink(input, async (storeId, actorId, lifetime) => {
    assert.equal(storeId, "store-a");
    assert.equal(actorId, "merchant-a");
    assert.equal(lifetime, signal);
    return {value:{ storeId: "store-b", actorId: "merchant-b", published: true }};
  }, signal), /publication not verified/);
  assert.deepEqual(calls, [dshOrigin + "/v1/public/stores/store-a"]);
});

test("offer verification retains original variant and rejects invalid targets before owner I/O", async t => {
  const input = { actorId: "merchant-a", storeId: "store-a", customerOrigin: "https://customer.example",
    dshOrigin: "http://127.0.0.1:3212", offer: { id: "offer-a", variantId: "variant-a" } };
  let reads = 0;
  t.mock.method(globalThis, "fetch", async raw => {
    reads++;
    assert.equal(String(raw), input.dshOrigin + "/v1/public/stores/store-a/offers/offer-a");
    input.offer.id = "offer-b";
    input.offer.variantId = "variant-b";
    return Response.json({ id: "offer-a", variantId: "variant-b", name: "Product", storeId: "store-a", available: true, priceYer: 100 }, { headers: { "Cache-Control": "no-store" } });
  });
  const signal = new AbortController().signal;
  const read = async () => assert.fail("private read on unverified target");
  await assert.rejects(verifyMerchantPublicLink(input, read, signal), /Unexpected public variant/);
  await assert.rejects(verifyMerchantPublicLink({ ...input, offer: { id: "offer-a", variantId: "" } }, read, signal), { status: 400 });
  assert.equal(reads, 1);
});
