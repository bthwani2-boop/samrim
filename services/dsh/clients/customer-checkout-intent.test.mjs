import assert from "node:assert/strict";
import { test } from "node:test";
import * as checkout from "./customer-checkout-review.ts";

const origin = "http://127.0.0.1:3202";
const bearer = Buffer.alloc(32, 14).toString("base64url");
const actor = "customer-a";
const store = "store-a";
const operation = "checkout-intent-test";
const input = { expectedCartVersion: 4, salesChannel: "DIRECT", recipientPurpose: "SELF", fulfillmentMode: "CUSTOMER_PICKUP" };
const receipt = { checkoutId: "checkout-0123456789abcdef0123456789abcdef", operationId: operation,
  actorId: actor, storeId: store, cartVersion: 4, salesChannel: "DIRECT", recipientPurpose: "SELF",
  fulfillmentMode: "CUSTOMER_PICKUP", status: "INTENT_RECORDED" };
const json = (value, status = 200) => Response.json(value, { status, headers: { "Cache-Control": "no-store" } });

test("checkout intent uses the original operation and detached selection", async t => {
  const command = { ...input };
  const f = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(new URL(url).pathname, "/v1/carts/store-a/checkout-intents/" + operation);
    assert.equal(init.method, "POST");
    assert.deepEqual(JSON.parse(init.body), input);
    command.expectedCartVersion = 5;
    return json(receipt);
  });
  assert.deepEqual(await checkout.recordCurrentCustomerCheckoutIntent(origin, bearer, actor, store, operation, command), receipt);
  assert.equal(f.mock.callCount(), 1);
});

test("checkout intent readback must match actor Store and original operation", async t => {
  const f = t.mock.method(globalThis, "fetch", async (_url, init) => {
    assert.equal(init.method, "GET");
    assert.equal(init.body, undefined);
    return json(receipt);
  });
  assert.deepEqual(await checkout.readCurrentCustomerCheckoutIntent(origin, bearer, actor, store, operation), receipt);
  for (const value of [
    { ...receipt, actorId: "customer-b" }, { ...receipt, storeId: "store-b" },
    { ...receipt, operationId: "another-operation" }, { ...receipt, checkoutId: "invalid" },
    { ...receipt, status: "CREATED" }, { ...receipt, totalYer: "100" },
  ]) {
    f.mock.mockImplementation(async () => json(value));
    await assert.rejects(checkout.readCurrentCustomerCheckoutIntent(origin, bearer, actor, store, operation),
      { status: 502, code: "OWNER_RESPONSE_INVALID" });
  }
});

test("ambiguous command response is not a definite failure or an Order", async t => {
  const f = t.mock.method(globalThis, "fetch", async () => json({ ...receipt, cartVersion: 5 }));
  await assert.rejects(checkout.recordCurrentCustomerCheckoutIntent(origin, bearer, actor, store, operation, input),
    { status: 502, code: "OPERATION_RESULT_UNKNOWN" });
  f.mock.mockImplementation(async () => json({ error: "CHECKOUT_INTENT_CONFLICT" }, 409));
  await assert.rejects(checkout.recordCurrentCustomerCheckoutIntent(origin, bearer, actor, store, operation, input),
    { status: 409, code: "CHECKOUT_INTENT_CONFLICT" });
  f.mock.mockImplementation(async () => json({ error: "CHECKOUT_INTENT_NOT_FOUND" }, 404));
  await assert.rejects(checkout.readCurrentCustomerCheckoutIntent(origin, bearer, actor, store, operation),
    { status: 404, code: "CHECKOUT_INTENT_NOT_FOUND" });
});

test("unsafe operation identity and unknown input fields never carry a bearer", async t => {
  const f = t.mock.method(globalThis, "fetch", async () => json(receipt));
  for (const key of ["short", "operation/else", "operation%2fother", "operation-id\n"]) {
    await assert.rejects(checkout.recordCurrentCustomerCheckoutIntent(origin, bearer, actor, store, key, input),
      { status: 400, code: "INVALID_REQUEST" });
  }
  await assert.rejects(checkout.recordCurrentCustomerCheckoutIntent(origin, bearer, actor, store, operation,
    { ...input, totalYer: "1" }), { status: 400, code: "INVALID_REQUEST" });
  assert.equal(f.mock.callCount(), 0);
});

test("readback and public receipt admission reject invalid selector scopes before transport", async t => {
  const f = t.mock.method(globalThis, "fetch", async () => json(receipt));
  for (const [a, s, op] of [["", store, operation], [actor, "bad/store", operation], [actor, store, "short"]]) {
    await assert.rejects(checkout.readCurrentCustomerCheckoutIntent(origin, bearer, a, s, op),
      { status: 400, code: "INVALID_REQUEST" });
    assert.throws(() => checkout.parseCustomerCheckoutIntentReceipt(receipt, a, s, op),
      { status: 502, code: "OWNER_RESPONSE_INVALID" });
  }
  assert.equal(f.mock.callCount(), 0);
  assert.deepEqual(checkout.captureCustomerCheckoutReviewInput(input), input);
  assert.throws(() => checkout.parseCustomerCheckoutIntentReceipt(receipt, actor, store, operation, { ...input, totalYer: 1 }),
    { status: 502, code: "OWNER_RESPONSE_INVALID" });
});

test("intent directory is bounded, ordered, private and never selects an active attempt", async t => {
  const entries = Array.from({length: 20}, (_, i) => ({
    ...receipt, checkoutId: "checkout-" + i.toString(16).padStart(32, "0"),
    operationId: "operation-" + String(i).padStart(2, "0"),
  }));
  const page = { actorId: actor, storeId: store, intents: entries, nextCursor: entries.at(-1).operationId };
  const empty = { actorId: actor, storeId: store, intents: [] };
  const fetch = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(new URL(url).pathname, "/v1/carts/store-a/checkout-intents");
    assert.equal(init.method, "GET");
    assert.equal(init.body, undefined);
    return json(new URL(url).searchParams.has("after") ? empty : page);
  });
  assert.deepEqual(await checkout.listCurrentCustomerCheckoutIntents(origin, bearer, actor, store), page);
  assert.deepEqual(await checkout.listCurrentCustomerCheckoutIntents(origin, bearer, actor, store, page.nextCursor), empty);
  for (const after of ["", "short", "invalid/cursor", null]) {
    await assert.rejects(checkout.listCurrentCustomerCheckoutIntents(origin, bearer, actor, store, after), { status: 400 });
  }
  assert.equal(fetch.mock.callCount(), 2);
  for (const raw of [
    null, { ...page, actorId: "customer-b" }, { ...page, storeId: "store-b" },
    { ...page, active: entries[0] }, { ...page, nextCursor: "operation-00" },
    { ...page, intents: entries.slice(0, 1) }, { ...page, intents: [...entries, entries[0]] },
    { ...empty, intents: [entries[1], entries[0]] }, { ...empty, intents: [entries[0], entries[0]] },
    { ...empty, intents: [entries[0], { ...entries[1], checkoutId: entries[0].checkoutId }] },
    { ...empty, intents: [{ ...entries[0], actorId: "customer-b" }] },
    { ...empty, intents: [{ ...entries[0], storeId: "store-b" }] },
    { ...empty, intents: [{ ...entries[0], recipientPhone: "+967700000001" }] },
    { ...empty, intents: [{ ...entries[0], operationId: "short" }] },
  ]) {
    assert.throws(() => checkout.parseCustomerCheckoutIntentPage(raw, actor, store), { code: "OWNER_RESPONSE_INVALID" });
  }
  assert.throws(() => checkout.parseCustomerCheckoutIntentPage(empty, "", store), { code: "OWNER_RESPONSE_INVALID" });
  assert.throws(() => checkout.parseCustomerCheckoutIntentPage(empty, actor, "bad/store"), { code: "OWNER_RESPONSE_INVALID" });
  assert.throws(() => checkout.parseCustomerCheckoutIntentPage(empty, actor, store, "short"), { code: "OWNER_RESPONSE_INVALID" });
  assert.throws(() => checkout.parseCustomerCheckoutIntentPage({ ...empty, intents: [entries[0]] }, actor, store, entries[0].operationId), { code: "OWNER_RESPONSE_INVALID" });
  assert.deepEqual(checkout.parseCustomerCheckoutIntentPage({ ...empty, intents: [entries[0]] }, actor, store), { ...empty, intents: [entries[0]] });
  fetch.mock.mockImplementation(async () => json({ error: "UNAUTHORIZED_OR_OWNER_UNAVAILABLE" }, 401));
  await assert.rejects(checkout.listCurrentCustomerCheckoutIntents(origin, bearer, actor, store), { status: 401 });
});

test("multi-Store composition records a detached canonical selection and exact original receipts", async t => {
  const second = { ...receipt, storeId: "store-b", operationId: "another-child", checkoutId: "checkout-1123456789abcdef0123456789abcdef" };
  const children = [receipt, second];
  const selected = children.map(({storeId, operationId}) => ({storeId, operationId})).reverse();
  const parent = "parent-operation";
  const value = { parentCheckoutId: "multi-checkout-0123456789abcdef0123456789abcdef", actorId: actor,
    operationId: parent, children, status: "COMPOSITION_RECORDED" };
  const f = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(new URL(url).pathname, "/v1/customers/me/multi-store-checkouts/" + parent);
    if (init.method === "POST") {
      assert.deepEqual(JSON.parse(init.body), { children: children.map(({storeId, operationId}) => ({storeId, operationId})) });
      selected[0].storeId = "store-c";
    } else assert.equal(init.body, undefined);
    return json(value);
  });
  assert.deepEqual(await checkout.recordCurrentCustomerCheckoutComposition(origin, bearer, actor, parent, selected), value);
  assert.deepEqual(await checkout.readCurrentCustomerCheckoutComposition(origin, bearer, actor, parent), value);
  for (const bad of [[], [selected[0]], [selected[0], selected[0]], [{ ...selected[0], totalYer: "1" }, selected[1]],
    [{storeId: "store-a", operationId: "short"}, selected[0]], [{storeId: "bad/store", operationId: "valid-operation"}, selected[0]],
    [{...selected[0], storeId: "store-a"}, selected[1]], [{...selected[0], operationId: selected[1].operationId}, selected[1]],
    null, Array.from({length: 21}, (_,i) => ({storeId: "store-"+i, operationId: "operation-"+i}))]) {
    await assert.rejects(checkout.recordCurrentCustomerCheckoutComposition(origin, bearer, actor, parent, bad), {status: 400});
  }
  assert.equal(f.mock.callCount(), 2);
  for (const bad of [null, {...value, status: "COMPLETED"}, {...value, actorId: "customer-b"},
    {...value, operationId: "wrong-operation"}, {...value, totalYer: "1"}, {...value, parentCheckoutId: receipt.checkoutId},
    {...value, children: []}, {...value, children: [second, receipt]}, {...value, children: [receipt, receipt]},
    {...value, children: [receipt, {...second, actorId: "customer-b"}]},
    {...value, children: [receipt, {...second, checkoutId: receipt.checkoutId}]},
    {...value, children: [receipt, {...second, operationId: receipt.operationId}]},
    {...value, children: [receipt, {...second, status: "ALLOCATED"}]}]) {
    assert.throws(() => checkout.parseCustomerCheckoutComposition(bad, actor, parent), {code: "OWNER_RESPONSE_INVALID"});
  }
  const selection = children.map(({storeId,operationId}) => ({storeId,operationId}));
  f.mock.mockImplementation(async () => json({...value, children: [receipt, {...second, operationId: "different-child"}]}));
  await assert.rejects(checkout.recordCurrentCustomerCheckoutComposition(origin, bearer, actor, parent, selection),
    {status: 502, code: "OPERATION_RESULT_UNKNOWN"});
  f.mock.mockImplementation(async () => json({error: "CHECKOUT_COMPOSITION_CONFLICT"},409));
  await assert.rejects(checkout.recordCurrentCustomerCheckoutComposition(origin, bearer, actor, parent, selection),
    {status:409,code:"CHECKOUT_COMPOSITION_CONFLICT"});
  f.mock.mockImplementation(async () => json({error:"CHECKOUT_COMPOSITION_NOT_FOUND"},404));
  await assert.rejects(checkout.readCurrentCustomerCheckoutComposition(origin,bearer,actor,parent),
    {status:404,code:"CHECKOUT_COMPOSITION_NOT_FOUND"});
});

test("composition rejects invalid caller scopes and incomplete owner success", async t => {
  const second = {...receipt, storeId: "store-b", operationId: "another-child", checkoutId: "checkout-1123456789abcdef0123456789abcdef"};
  const parent = "parent-operation";
  const children = [receipt, second];
  const selection = children.map(({storeId, operationId}) => ({storeId, operationId}));
  const value = {parentCheckoutId:"multi-checkout-0123456789abcdef0123456789abcdef", actorId:actor, operationId:parent, children, status:"COMPOSITION_RECORDED"};
  const f = t.mock.method(globalThis, "fetch", async () => json(value));
  for (const [a, op] of [["",parent],[actor,"bad"]]) {
    await assert.rejects(checkout.recordCurrentCustomerCheckoutComposition(origin,bearer,a,op,selection), {status:400});
    await assert.rejects(checkout.readCurrentCustomerCheckoutComposition(origin,bearer,a,op), {status:400});
    assert.throws(() => checkout.parseCustomerCheckoutComposition(value,a,op), {code:"OWNER_RESPONSE_INVALID"});
  }
  assert.equal(f.mock.callCount(),0);
  assert.throws(() => checkout.parseCustomerCheckoutComposition({...value,parentCheckoutId:0},actor,parent), {code:"OWNER_RESPONSE_INVALID"});
  assert.throws(() => checkout.parseCustomerCheckoutComposition({...value,parentCheckoutId:"multi-checkout-zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz"},actor,parent), {code:"OWNER_RESPONSE_INVALID"});
  assert.throws(() => checkout.parseCustomerCheckoutComposition({...value,children:null},actor,parent), {code:"OWNER_RESPONSE_INVALID"});
  assert.throws(() => checkout.parseCustomerCheckoutComposition({...value,children:[receipt,null]},actor,parent), {code:"OWNER_RESPONSE_INVALID"});
  f.mock.mockImplementation(async () => json(value));
  await assert.rejects(checkout.recordCurrentCustomerCheckoutComposition(origin,bearer,actor,parent,[...selection,{storeId:"store-c",operationId:"third-child"}]), {code:"OPERATION_RESULT_UNKNOWN"});
});

test("canonical checkout identity is the same for receipt admission and public consumers", () => {
  assert.equal(checkout.isCustomerCheckoutId(receipt.checkoutId),true);
  for (const id of [null,undefined,123,{},new String(receipt.checkoutId),"",receipt.checkoutId+"\n",receipt.checkoutId.slice(0,-1),receipt.checkoutId+"0",receipt.checkoutId.toUpperCase(),"multi-"+receipt.checkoutId,receipt.checkoutId.replace(/.$/,"g")]) {
    assert.equal(checkout.isCustomerCheckoutId(id),false);
    assert.throws(()=>checkout.parseCustomerCheckoutIntentReceipt({...receipt,checkoutId:id},actor,store,operation),{status:502,code:"OWNER_RESPONSE_INVALID"});
  }
});

test("composition owner parser binds the entire original canonical selection", () => {
  const second = {...receipt, storeId:"store-b", operationId:"another-child", checkoutId:"checkout-1123456789abcdef0123456789abcdef"};
  const children = [receipt,second];
  const parent = "parent-operation";
  const value = {parentCheckoutId:"multi-checkout-0123456789abcdef0123456789abcdef",actorId:actor,operationId:parent,children,status:"COMPOSITION_RECORDED"};
  const selection = children.map(({storeId,operationId}) => ({storeId,operationId}));
  assert.deepEqual(checkout.parseCustomerCheckoutComposition(value,actor,parent,selection.slice().reverse()),value);
  let reads = 0;
  const accessor = {...selection[0], get operationId(){ reads++; return selection[0].operationId; }};
  for (const bad of [null, [], [selection[0]], [accessor,selection[1]], [selection[0],{...selection[1],operationId:"different-child"}],
    [selection[0],{...selection[1],storeId:"store-c"}], [...selection,{storeId:"store-c",operationId:"third-child"}]]) {
    assert.throws(()=>checkout.parseCustomerCheckoutComposition(value,actor,parent,bad),{code:"OWNER_RESPONSE_INVALID"});
  }
  assert.equal(reads,0);
});
