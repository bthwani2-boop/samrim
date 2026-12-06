import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import {
  parseCustomerCart, parseCustomerCartMerchandiseEstimate,
  parseCustomerCartResult, prepareCustomerCartChange, readCurrentCustomerCart,
  readCurrentCustomerCartMerchandiseEstimate, replaceCurrentCustomerCart,
} from "./customer-cart.ts";

const origin = "http://127.0.0.1:3202";
const bearer = Buffer.alloc(32, 8).toString("base64url");
const actor = "customer-a";
const store = "store-a";
const signal = () => new AbortController().signal;
const line = {offerId:"offer-a",variantId:"variant-a",name:"Rice",quantity:2,previewUnitYer:"550",previewAvailable:true};
const cart = {actorId:actor,storeId:store,version:4,lines:[line]};
const change = {operationId:"test-cart-operation",expectedVersion:3,lines:[{offerId:"offer-a",quantity:2}]};
const estimateLine = {offerId:"offer-a",variantId:"variant-a",quantity:2,unitYer:"550",lineTotalYer:"1100"};
const estimate = {actorId:actor,storeId:store,cartVersion:4,lines:[estimateLine],merchandiseSubtotalYer:"1100",checkoutReady:false};
const max = "9223372036854775807";
const owner = (body,status=200) => Response.json(body,{status,headers:{"Cache-Control":"no-store"}});
const invalid = {name:"DshCartError",code:"OWNER_RESPONSE_INVALID"};

test("cart preview admits exact scoped draft and signed int64 YER boundary only",()=>{
  assert.deepEqual(parseCustomerCart(cart,store,actor),cart);
  assert.deepEqual(parseCustomerCart({...cart,version:0,lines:[]},store,actor),{...cart,version:0,lines:[]});
  const bound = {...cart,lines:[{...line,previewUnitYer:max}]};
  assert.deepEqual(parseCustomerCart(bound,store,actor),bound);
  const overflow = {...cart,lines:[{...line,previewUnitYer:"9223372036854775808"}]};
  assert.throws(()=>parseCustomerCartResult({cart:overflow,replay:false},store,actor,change),invalid);
  for(const value of [null,[],{...cart,extra:true},{...cart,actorId:"other"},{...cart,storeId:"other"},
    {...cart,version:-1},{...cart,version:1.5},{...cart,lines:"bad"},{...cart,lines:Array(21).fill(line)},
    {...cart,lines:[null]},{...cart,lines:[line,line]},overflow,
    ...[ {extra:true},{offerId:"../x"},{variantId:"../x"},{name:" "},{name:"x".repeat(161)},
      {quantity:0},{quantity:1.5},{quantity:2147483648},{previewUnitYer:1},{previewUnitYer:"01"},
      {previewAvailable:"true"} ].map(v=>({...cart,lines:[{...line,...v}]}))]) {
    assert.throws(()=>parseCustomerCart(value,store,actor),invalid);
  }
});

test("cart commands are exact, bounded, detached and immutable before dispatch",()=>{
  const draft=structuredClone(change);
  const prepared=prepareCustomerCartChange(draft);
  assert.deepEqual(prepared,change);
  assert.ok(Object.isFrozen(prepared)&&Object.isFrozen(prepared.lines)&&Object.isFrozen(prepared.lines[0]));
  draft.lines[0].quantity=3;
  assert.deepEqual(prepared,change);
  assert.deepEqual(prepareCustomerCartChange({...change,expectedVersion:0,lines:[]}).lines,[]);
  for(const value of [null,[],{...change,extra:1},{...change,operationId:"short"},{...change,operationId:3},
    {...change,expectedVersion:"3"},{...change,expectedVersion:-1},{...change,expectedVersion:1.5},
    {...change,expectedVersion:Number.MAX_SAFE_INTEGER},{...change,lines:[] , actorId:actor},
    {...change,lines:null},{...change,lines:Array(21).fill(change.lines[0])},
    {...change,lines:[change.lines[0],change.lines[0]]},...[
      null,[],{offerId:"offer-a",quantity:1,price:1},{offerId:3,quantity:1},{offerId:"../x",quantity:1},
      {offerId:"offer-a",quantity:"1"},{offerId:"offer-a",quantity:0},{offerId:"offer-a",quantity:1.5},
      {offerId:"offer-a",quantity:2147483648},
    ].map(x=>({...change,lines:[x]}))]) {
    assert.throws(()=>prepareCustomerCartChange(value),{code:"INVALID_REQUEST"});
  }
});

test("only the exact requested version, lines and scope confirm a mutation receipt",()=>{
  for(const replay of [true,false]) assert.deepEqual(parseCustomerCartResult({cart,replay},store,actor,change),{cart,replay});
  for(const value of [null,[],{cart,replay:"yes"},{cart,replay:false,extra:1},
    ...[{actorId:"other"},{storeId:"other"},{version:5},{lines:[]},{lines:[{...line,quantity:3}]}]
      .map(v=>({cart:{...cart,...v},replay:false}))]) {
    assert.throws(()=>parseCustomerCartResult(value,store,actor,change),invalid);
  }
});

test("estimate validates exact nonpayable totals, scope, quantity and overflow",()=>{
  assert.deepEqual(parseCustomerCartMerchandiseEstimate(estimate,store,actor,4),estimate);
  const boundary={...estimate,lines:[{...estimateLine,quantity:1,unitYer:max,lineTotalYer:max}],merchandiseSubtotalYer:max};
  assert.deepEqual(parseCustomerCartMerchandiseEstimate(boundary,store,actor,4),boundary);
  for(const value of [null,[],{...estimate,extra:true},{...estimate,actorId:"other"},{...estimate,storeId:"other"},
    {...estimate,cartVersion:3},{...estimate,cartVersion:4.5},{...estimate,checkoutReady:true},{...estimate,lines:null},
    {...estimate,lines:[]},{...estimate,lines:Array(21).fill(estimateLine)},{...estimate,lines:[null]},
    {...estimate,lines:[estimateLine,estimateLine]},{...estimate,merchandiseSubtotalYer:1},
    {...estimate,merchandiseSubtotalYer:"0"},{...estimate,merchandiseSubtotalYer:"1099"},
    {...estimate,merchandiseSubtotalYer:"9223372036854775808"},
    ...[{extra:true},{offerId:"../x"},{variantId:"../x"},{quantity:0},{quantity:1.5},{quantity:2147483648},
      {unitYer:1},{unitYer:"0"},{unitYer:"9223372036854775808"},{lineTotalYer:1},{lineTotalYer:"0"},
      {lineTotalYer:"9223372036854775808"},{lineTotalYer:"1101"}].map(v=>({...estimate,lines:[{...estimateLine,...v}]})),
    {...estimate,lines:[boundary.lines[0],{...estimateLine,offerId:"offer-b"}]}]) {
    assert.throws(()=>parseCustomerCartMerchandiseEstimate(value,store,actor,4),invalid);
  }
});

test("GET, PUT and estimate use exact generated routes with explicit owner credentials",async t=>{
  const calls=t.mock.method(globalThis,"fetch",async(input,init)=>{
    const url = new URL(input);
    assert.equal(url.origin,origin);
    assert.equal(init.credentials,"omit");
    assert.equal(init.redirect,"error");
    assert.equal(init.cache,"no-store");
    assert.equal(init.headers.Authorization,"Bearer "+bearer);
    if(init.method==="PUT"){
      assert.equal(url.pathname,"/v1/carts/store-a");
      assert.equal(url.search,"");
      assert.equal(init.headers["Content-Type"],"application/json");
      assert.deepEqual(JSON.parse(init.body),change);
      return owner({cart,replay:true});
    }
    assert.equal(init.method,"GET");
    assert.equal(init.body,undefined);
    if(url.pathname.endsWith("/merchandise-estimate")){
      assert.equal(url.pathname,"/v1/carts/store-a/merchandise-estimate");
      assert.equal(url.search,"?expectedVersion=4");
      return owner(estimate);
    }
    assert.equal(url.pathname,"/v1/carts/store-a");
    return owner(cart);
  });
  assert.deepEqual(await readCurrentCustomerCart(origin,bearer,store,actor,signal()),cart);
  assert.deepEqual(await replaceCurrentCustomerCart(origin,bearer,store,actor,change,signal()),{cart,replay:true});
  assert.deepEqual(await readCurrentCustomerCartMerchandiseEstimate(origin,bearer,store,actor,4,signal()),estimate);
  assert.equal(calls.mock.callCount(),3);
});

test("invalid origins, path selectors, credentials and local commands cannot dispatch",async t=>{
  const calls=t.mock.method(globalThis,"fetch",()=>assert.fail("unsafe dispatch"));
  for(const bad of ["http://evil.test:3202","https://127.0.0.1:3202",origin+"/","http://127.0.0.1:65536",null]){
    await assert.rejects(readCurrentCustomerCart(bad,bearer,store,actor,signal()),{code:"OWNER_UNAVAILABLE"});
  }
  for(const bad of ["../x",null]){
    await assert.rejects(readCurrentCustomerCart(origin,bearer,bad,actor,signal()),{code:"OWNER_UNAVAILABLE"});
  }
  for(const bad of ["",null," actor","x".repeat(129)]){
    await assert.rejects(readCurrentCustomerCart(origin,bearer,store,bad,signal()),{code:"UNAUTHORIZED"});
  }
  await assert.rejects(readCurrentCustomerCart(origin,"bad",store,actor,signal()),{code:"UNAUTHORIZED"});
  for(const bad of [undefined,-1,1.5]){
    await assert.rejects(readCurrentCustomerCartMerchandiseEstimate(origin,bearer,store,actor,bad,signal()),{code:"INVALID_REQUEST"});
  }
  await assert.rejects(replaceCurrentCustomerCart(origin,bearer,store,actor,{...change,operationId:"bad"},signal()),{code:"INVALID_REQUEST"});
  assert.equal(calls.mock.callCount(),0);
});

test("owner denials, stale estimates and mutation conflicts are explicit without retries",async t=>{
  let status=400, failureCode="INVALID_REQUEST";
  const calls=t.mock.method(globalThis,"fetch",async()=>owner({error:failureCode},status));
  for(const [s,code] of [[400,"INVALID_REQUEST"],[401,"UNAUTHORIZED"],[403,"UNAUTHORIZED"],
    [404,"STORE_OR_OFFER_NOT_AVAILABLE"],[409,"CART_VERSION_OR_OPERATION_CONFLICT"],[503,"OPERATION_RESULT_UNKNOWN"]]){
    status=s; failureCode=[401,403].includes(s)?"UNAUTHORIZED_OR_OWNER_UNAVAILABLE":code;
    await assert.rejects(replaceCurrentCustomerCart(origin,bearer,store,actor,change,signal()),{code});
  }
  status=409; failureCode="CART_VERSION_CONFLICT";
  await assert.rejects(readCurrentCustomerCartMerchandiseEstimate(origin,bearer,store,actor,4,signal()),{code:"ESTIMATE_NOT_AVAILABLE"});
  status=503;
  await assert.rejects(readCurrentCustomerCart(origin,bearer,store,actor,signal()),{code:"OWNER_UNAVAILABLE"});
  assert.equal(calls.mock.callCount(),8);
});

test("lost, invalid or stale owner responses never confirm a write or automatically retry",async t=>{
  let reply=()=>{throw Error("network lost");};
  const calls=t.mock.method(globalThis,"fetch",async()=>reply());
  const read=()=>readCurrentCustomerCart(origin,bearer,store,actor,signal());
  const write=()=>replaceCurrentCustomerCart(origin,bearer,store,actor,change,signal());
  await assert.rejects(read(),{code:"OWNER_NETWORK_UNAVAILABLE"});
  await assert.rejects(write(),{code:"OPERATION_RESULT_UNKNOWN"});
  reply=()=>Response.json(cart);
  await assert.rejects(read(),invalid);
  await assert.rejects(write(),{code:"OPERATION_RESULT_UNKNOWN"});
  reply=()=>owner({cart:{...cart,version:5},replay:true});
  await assert.rejects(write(),{code:"OPERATION_RESULT_UNKNOWN"});
  reply=()=>owner({...estimate,checkoutReady:true});
  await assert.rejects(readCurrentCustomerCartMerchandiseEstimate(origin,bearer,store,actor,4,signal()),invalid);
  const cancelled=new AbortController();
  cancelled.abort();
  await assert.rejects(readCurrentCustomerCart(origin,bearer,store,actor,cancelled.signal),{code:"OWNER_RESPONSE_STALE"});
  await assert.rejects(replaceCurrentCustomerCart(origin,bearer,store,actor,change,cancelled.signal),{code:"OPERATION_RESULT_UNKNOWN"});
  assert.equal(calls.mock.callCount(),6);
});

test("malformed or mismatched owner errors cannot prove cart command rejection",async t=>{
  let response=()=>owner({error:"OWNER_REJECTED"},409);
  t.mock.method(globalThis,"fetch",async()=>response());
  const write=()=>replaceCurrentCustomerCart(origin,bearer,store,actor,change,signal());
  await assert.rejects(write(),{code:"OPERATION_RESULT_UNKNOWN"});
  response=()=>owner({error:"CART_VERSION_OR_OPERATION_CONFLICT",extra:true},409);
  await assert.rejects(write(),{code:"OPERATION_RESULT_UNKNOWN"});
  response=()=>Response.json({error:"CART_VERSION_OR_OPERATION_CONFLICT"},{status:409});
  await assert.rejects(write(),{code:"OPERATION_RESULT_UNKNOWN"});
});


test("cart actor and Store context are exact canonical references on every boundary", async t => {
  const invalidActors = [null, 123, true, ["customer-a"], {}, "", "a ", " a", "a\u0000b", "a\u0085b", "\uD800", "\u0639".repeat(65), "\u{1F600}".repeat(33), "a".repeat(129)];
  const validActors = ["customer-a", "\u0639".repeat(64), "\u{1F600}".repeat(32), "\uFEFFactor", "a\uFFFDb", "a b", "a".repeat(128)];
  for (const id of validActors) {
    assert.equal(parseCustomerCart({...cart,actorId:id},store,id).actorId,id);
    assert.equal(parseCustomerCartResult({cart:{...cart,actorId:id},replay:false},store,id,change).cart.actorId,id);
    assert.equal(parseCustomerCartMerchandiseEstimate({...estimate,actorId:id},store,id,4).actorId,id);
  }
  const fetch = t.mock.method(globalThis,"fetch",()=>assert.fail("invalid actor or Store must not dispatch"));
  for (const id of invalidActors) {
    assert.throws(()=>parseCustomerCart({...cart,actorId:id},store,id),invalid);
    assert.throws(()=>parseCustomerCartResult({cart:{...cart,actorId:id},replay:false},store,id,change),invalid);
    assert.throws(()=>parseCustomerCartMerchandiseEstimate({...estimate,actorId:id},store,id,4),invalid);
    await assert.rejects(readCurrentCustomerCart(origin,bearer,store,id,signal()),{code:"UNAUTHORIZED"});
    await assert.rejects(replaceCurrentCustomerCart(origin,bearer,store,id,change,signal()),{code:"UNAUTHORIZED"});
    await assert.rejects(readCurrentCustomerCartMerchandiseEstimate(origin,bearer,store,id,4,signal()),{code:"UNAUTHORIZED"});
  }
  for (const id of [123,null,["store-a"],"","../other"]) {
    assert.throws(()=>parseCustomerCart({...cart,storeId:id},id,actor),invalid);
    assert.throws(()=>parseCustomerCartMerchandiseEstimate({...estimate,storeId:id},id,actor,4),invalid);
  }
  await assert.rejects(readCurrentCustomerCart(origin,[bearer],store,actor,signal()),{code:"UNAUTHORIZED"});
  assert.equal(fetch.mock.callCount(),0);
});

test("cart HTTP rejection belongs to the exact dispatched operation", async t => {
  const read = () => readCurrentCustomerCart(origin,bearer,store,actor,signal());
  const estimateRead = () => readCurrentCustomerCartMerchandiseEstimate(origin,bearer,store,actor,4,signal());
  const write = () => replaceCurrentCustomerCart(origin,bearer,store,actor,change,signal());
  let status, code;
  const fetch = t.mock.method(globalThis,"fetch",async()=>owner({error:code},status));
  for (const [s,c] of [[404,"STORE_OR_OFFER_NOT_AVAILABLE"],[409,"CART_VERSION_OR_OPERATION_CONFLICT"]]) {
    status=s; code=c;
    await assert.rejects(read(),invalid);
    await assert.rejects(estimateRead(),invalid);
    await assert.rejects(write(),{status:s,code:c});
  }
  for (const c of ["CART_VERSION_CONFLICT","CART_EMPTY_OR_TOO_LARGE","CART_LINE_UNAVAILABLE","MERCHANDISE_AMOUNT_OUT_OF_RANGE"]) {
    status=409; code=c;
    await assert.rejects(read(),invalid);
    await assert.rejects(write(),{code:"OPERATION_RESULT_UNKNOWN"});
    await assert.rejects(estimateRead(),{status:409,code:"ESTIMATE_NOT_AVAILABLE"});
  }
  status=401; code="UNAUTHORIZED";
  await assert.rejects(read(),invalid);
  await assert.rejects(estimateRead(),invalid);
  await assert.rejects(write(),{status:401,code:"UNAUTHORIZED"});
  status=403; code="UNAUTHORIZED";
  await assert.rejects(read(),invalid);
  await assert.rejects(estimateRead(),invalid);
  await assert.rejects(write(),{status:403,code:"UNAUTHORIZED"});
  assert.equal(fetch.mock.callCount(),24);
});

test("cart retains the bounded rejection representation on real HTTP without retry", async t => {
  const requests = [];
  let padding = 4096;
  const server = createServer((req,res) => {
    requests.push([req.method,req.url]);
    const conflict = req.method === "PUT" ? "CART_VERSION_OR_OPERATION_CONFLICT"
      : req.url.endsWith("merchandise-estimate?expectedVersion=4") ? "CART_VERSION_CONFLICT" : "INVALID_REQUEST";
    const json = JSON.stringify({error:conflict});
    const body = json.padEnd(padding," ");
    res.writeHead(conflict === "INVALID_REQUEST" ? 400 : 409, {
      "Content-Type":"application/json","Cache-Control":"no-store","Content-Length":Buffer.byteLength(body),
    });
    res.end(body);
    req.resume();
  });
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  const local = "http://127.0.0.1:"+server.address().port;
  const operations = [
    [()=>readCurrentCustomerCart(local,bearer,store,actor,signal()),"INVALID_REQUEST","OWNER_RESPONSE_INVALID"],
    [()=>readCurrentCustomerCartMerchandiseEstimate(local,bearer,store,actor,4,signal()),"ESTIMATE_NOT_AVAILABLE","OWNER_RESPONSE_INVALID"],
    [()=>replaceCurrentCustomerCart(local,bearer,store,actor,change,signal()),"CART_VERSION_OR_OPERATION_CONFLICT","OPERATION_RESULT_UNKNOWN"],
  ];
  for (const [send,allowed,rejected] of operations) {
    padding=4096;
    await assert.rejects(send(),{code:allowed});
    padding=4097;
    await assert.rejects(send(),{status:502,code:rejected});
  }
  assert.deepEqual(requests,[
    ["GET","/v1/carts/store-a"],["GET","/v1/carts/store-a"],
    ["GET","/v1/carts/store-a/merchandise-estimate?expectedVersion=4"],["GET","/v1/carts/store-a/merchandise-estimate?expectedVersion=4"],
    ["PUT","/v1/carts/store-a"],["PUT","/v1/carts/store-a"],
  ]);
});

test("commerce wire rejects accessors, hidden members, sparse arrays and impossible revisions", () => {
  let reads = 0;
  const accessor = (value, key) => Object.defineProperty({...value}, key, {
    enumerable: true, get() { reads++; return value[key]; },
  });
  const hidden = value => Object.defineProperty({...value}, "hidden", {value: true});
  const symbol = value => ({...value, [Symbol("extra")]: true});
  const oddList = value => Object.assign([...value], {extra: true});
  for (const value of [accessor(cart, "version"), hidden(cart), symbol(cart),
    {...cart, lines:[accessor(line, "quantity")]}, {...cart, lines:[hidden(line)]},
    {...cart, lines:oddList(cart.lines)}, {...cart, lines:Array(1)},
    {...cart, version:0}, {...cart, lines:[{...line, previewUnitYer:"0"}]}]) {
    assert.throws(() => parseCustomerCart(value, store, actor), invalid);
  }
  for (const value of [accessor(change, "expectedVersion"), hidden(change), symbol(change),
    {...change, lines:[accessor(change.lines[0], "quantity")]},
    {...change, lines:oddList(change.lines)}, {...change, lines:Array(1)}]) {
    assert.throws(() => prepareCustomerCartChange(value), {code:"INVALID_REQUEST"});
  }
  for (const value of [accessor(estimate, "merchandiseSubtotalYer"), hidden(estimate), symbol(estimate),
    {...estimate, lines:[accessor(estimateLine, "unitYer")]}, {...estimate, lines:oddList(estimate.lines)},
    {...estimate, lines:Array(1)}]) {
    assert.throws(() => parseCustomerCartMerchandiseEstimate(value,store,actor,4), invalid);
  }
  for (const version of [0,-1]) {
    assert.throws(() => parseCustomerCartMerchandiseEstimate({...estimate,cartVersion:version},store,actor,version), invalid);
  }
  assert.throws(() => parseCustomerCartResult(accessor({cart,replay:false},"replay"),store,actor,change), invalid);
  assert.equal(reads,0);
  const raw = structuredClone(cart);
  const accepted = parseCustomerCart(raw,store,actor);
  raw.lines[0].quantity=9;
  assert.equal(accepted.lines[0].quantity,2);
  const rawEstimate=structuredClone(estimate);
  const acceptedEstimate=parseCustomerCartMerchandiseEstimate(rawEstimate,store,actor,4);
  rawEstimate.lines[0].unitYer="1";
  assert.equal(acceptedEstimate.lines[0].unitYer,"550");
});

test("commerce admission rejects exotic records and arrays and retains valid unavailable drafts", () => {
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  const revokedList = Proxy.revocable([], {});
  revokedList.revoke();
  const derived = Object.assign(Object.create({}), cart);
  const subclass = Object.setPrototypeOf([...cart.lines], Object.create(Array.prototype));
  const impossibleLength = new Proxy([...cart.lines], {
    getOwnPropertyDescriptor(target, key) {
      const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
      return key === "length" ? {...descriptor, value:-1} : descriptor;
    },
  });
  let reads = 0;
  const getterList = Object.defineProperty([...cart.lines], "0", {
    enumerable:true, get(){ reads++; return line; },
  });
  const hiddenIndex = Object.defineProperty([...cart.lines], "0", {enumerable:false});
  for (const value of [revoked.proxy, derived,
    {...cart,lines:revokedList.proxy}, {...cart,lines:subclass}, {...cart,lines:impossibleLength},
    {...cart,lines:getterList}, {...cart,lines:hiddenIndex}]) {
    assert.throws(()=>parseCustomerCart(value,store,actor),invalid);
  }
  assert.equal(reads,0);
  const unavailable={...cart,lines:[{...line,previewUnitYer:"0",previewAvailable:false}]};
  assert.deepEqual(parseCustomerCart(unavailable,store,actor),unavailable);
  const ownNullPrototype=Object.assign(Object.create(null),cart);
  assert.deepEqual(parseCustomerCart(ownNullPrototype,store,actor),cart);
});

test("native cart projections share the exact 64 KiB response ceiling", async t => {
  let payload, size = 65536;
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    const body = JSON.stringify(payload);
    return new Response(body + " ".repeat(size - Buffer.byteLength(body)), {
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  });
  for (const [body, request, code] of [
    [cart, () => readCurrentCustomerCart(origin,bearer,store,actor,signal()), "OWNER_RESPONSE_INVALID"],
    [estimate, () => readCurrentCustomerCartMerchandiseEstimate(origin,bearer,store,actor,4,signal()), "OWNER_RESPONSE_INVALID"],
    [{cart,replay:false}, () => replaceCurrentCustomerCart(origin,bearer,store,actor,change,signal()), "OPERATION_RESULT_UNKNOWN"],
  ]) {
    payload = body;
    size = 65536;
    assert.deepEqual(await request(), body);
    size++;
    await assert.rejects(request(), {code});
  }
  assert.equal(fetch.mock.callCount(), 6);
});
