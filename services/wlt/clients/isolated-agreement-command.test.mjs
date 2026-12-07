import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import * as sdk from "./index.ts";

const token = Buffer.alloc(32, 9).toString("base64url");
const input = Object.freeze({ version: 2, proposalOperationId: "proposal-0002",
  operationId: "decision-0002", decision: "ACCEPTED", reason: "موافقة على الشروط" });
const origin = "http://127.0.0.1:3203";
const store = "store-a";
const receipt = { storeId: store, version: input.version, proposalOperationId: input.proposalOperationId,
  operationId: input.operationId, state: "RECORDED" };
const reply = (value, status = 200) => Response.json(value, { status, headers: {
  "Cache-Control": "no-store",
  ...(status === 401 ? { "WWW-Authenticate": 'Bearer realm="wlt"' } : {}),
} });
const proposal = Object.freeze({
  expectedVersion: 0, operationId: "proposal-0001", feeModel: "SUBSCRIPTION", collector: "STORE_MANAGED",
  subscriptionAmountYer: "9007199254740993", subscriptionPeriodDays: 30, fulfillmentModes: ["CUSTOMER_PICKUP"],
  proposedEffectiveAt: "2027-01-01T10:00:00.000001+03:00", reason: "مقترح اشتراك",
});
const proposed = { storeId: store, version: 1, operationId: proposal.operationId, state: "RECORDED" };

test("shared agreement claim admits exact SHA256 and UUIDv4, never replaces persisted identity", async () => {
  const fingerprint = "a".repeat(64), previous = "b".repeat(64);
  const id = "6408a285-10ac-4657-be4f-000000000001";
  const create = () => assert.fail("must not allocate");
  const unconfirmed = { outcome: "UNCONFIRMED" };
  assert.equal(Object.hasOwn(sdk, "resolveAgreementRecovery"), false);
  for (const invalid of [null, 7, "", "a".repeat(63), "a".repeat(65), "A".repeat(64), fingerprint + "\n"]) {
    assert.equal(sdk.isAgreementRecoveryFingerprint(invalid), false);
    assert.deepEqual(await sdk.claimAgreementRecovery([invalid], create,
      async () => assert.fail("invalid fingerprint read storage"), async () => assert.fail("wrote"), () => true), unconfirmed);
  }
  for (const invalid of [[], [fingerprint, "bad"]]) {
    assert.deepEqual(await sdk.claimAgreementRecovery(invalid, create,
      async () => assert.fail("invalid fingerprint read storage"), async () => assert.fail("wrote"), () => true), unconfirmed);
  }
  for (const invalid of [undefined, 7, {}, "", `${fingerprint}:${id}\n`, `${"c".repeat(64)}:${id}`, `${fingerprint}:------------------------------------`]) {
    assert.deepEqual(await sdk.claimAgreementRecovery([fingerprint, previous], create,
      async () => invalid, async () => assert.fail("replaced invalid generation"), () => true), unconfirmed);
  }
  const historical = `${previous}:${id}`;
  assert.deepEqual(await sdk.claimAgreementRecovery([fingerprint, previous], create,
    async () => historical, async () => assert.fail("rewrote historical generation"), () => true),
    { outcome: "CONFIRMED", operationId: id });
  for (const invalid of [null, 7, {}, id + "\n", "------------------------------------"]) {
    assert.deepEqual(await sdk.claimAgreementRecovery([fingerprint], () => invalid,
      async () => null, async () => assert.fail("wrote invalid ID"), () => true), unconfirmed);
  }
  let stored = null;
  assert.deepEqual(await sdk.claimAgreementRecovery([fingerprint, previous], () => id,
    async () => stored, async value => { stored = value; }, () => true), { outcome: "CONFIRMED", operationId: id });
  assert.equal(stored, `${fingerprint}:${id}`);
});

test("agreement claim requires readback and refuses replaced generations without changing historical records", async () => {
  const fingerprint = "a".repeat(64), id = "6408a285-10ac-4657-be4f-000000000001";
  const record = fingerprint + ":" + id;
  let stored = null, writes = 0, admitted = true, silent = true, allocations = 0;
  const claim = () => sdk.claimAgreementRecovery([fingerprint], () => { allocations++; return id; },
    async () => stored, async value => { writes++; if (!silent) stored = value; }, () => admitted);
  assert.deepEqual(await claim(), { outcome: "UNCONFIRMED" });
  assert.equal(stored, null);
  silent = false;
  assert.deepEqual(await claim(), { outcome: "CONFIRMED", operationId: id });
  assert.equal(stored, record);
  const before = allocations;
  assert.deepEqual(await claim(), { outcome: "CONFIRMED", operationId: id });
  assert.equal(allocations, before);
  assert.equal(writes, 2);
  let reads = 0;
  assert.deepEqual(await sdk.claimAgreementRecovery([fingerprint], () => assert.fail("allocated"),
    async () => ++reads === 1 ? record : null, async () => assert.fail("overwrote"), () => true),
    { outcome: "UNCONFIRMED" });
  admitted = false;
  assert.deepEqual(await claim(), { outcome: "NOT_ADMITTED" });
  assert.equal(stored, record);
});

test("Merchant decision draft is detached, immutable and rejects noncanonical fields before recovery", () => {
  const { operationId, ...draft } = input;
  const frozen = sdk.prepareMerchantAgreementDecisionDraft(draft);
  assert.deepEqual(frozen, draft);
  assert.ok(Object.isFrozen(frozen));
  draft.reason = "different terms";
  assert.equal(frozen.reason, input.reason);
  const command = sdk.prepareMerchantAgreementDecision({ ...frozen, operationId });
  assert.deepEqual(command, input);
  assert.ok(Object.isFrozen(command));
  const invalid = [
    { ...frozen, operationId }, { ...frozen, version: 0 },
    { ...frozen, decision: "FINANCE_APPROVED" },
    { ...frozen, proposalOperationId: "short" }, { ...frozen, reason: " leading" },
    Object.assign(Object.create({ version: frozen.version }), {
      proposalOperationId: frozen.proposalOperationId, decision: frozen.decision, reason: frozen.reason,
    }),
  ];
  let invoked = 0;
  invalid.push(Object.defineProperty({ ...frozen }, "reason", { enumerable: true, get() { invoked++; return frozen.reason; } }));
  for (const value of invalid) assert.throws(() => sdk.prepareMerchantAgreementDecisionDraft(value), { outcome: "NOT_SENT", status: 400 });
  assert.equal(invoked, 0);
});

test("Finance proposal sends exact terms and verifies receipt against the next version", async t => {
  const request = t.mock.method(globalThis, "fetch", async () => reply(proposed));
  const signal = new AbortController().signal;
  assert.deepEqual(await sdk.recordIsolatedFinanceAgreementProposal(origin, token, store, proposal, signal), proposed);
  const { arguments: [url, options] } = request.mock.calls[0];
  assert.equal(String(url), origin + "/v1/operators/stores/store-a/commercial-agreement/proposals");
  assert.equal(options.method, "POST");
  assert.deepEqual(JSON.parse(options.body), proposal);

  const { subscriptionAmountYer, subscriptionPeriodDays, ...common } = proposal;
  const commission = { ...common, feeModel: "COMMISSION", commissionBasisPoints: 0,
    proposedEffectiveAt: common.proposedEffectiveAt.replace(".000001", ".0000010000") };
  assert.deepEqual(await sdk.recordIsolatedFinanceAgreementProposal(origin, token, store, commission, signal), proposed);
  assert.deepEqual(JSON.parse(request.mock.calls[1].arguments[1].body), commission);
});

test("invalid Finance proposal terms and pre-aborted requests dispatch nothing", async t => {
  const request = t.mock.method(globalThis, "fetch", async () => assert.fail("must not dispatch"));
  const signal = new AbortController().signal;
  const changes = [
    { expectedVersion: Number.MAX_SAFE_INTEGER }, { expectedVersion: -1 }, { operationId: "short" },
    { subscriptionAmountYer: "9223372036854775808" }, { subscriptionAmountYer: 9007199254740992 },
    { subscriptionAmountYer: "01" }, { subscriptionPeriodDays: 2147483648 }, { commissionBasisPoints: 0 },
    { fulfillmentModes: ["CUSTOMER_PICKUP", "CUSTOMER_PICKUP"] }, { fulfillmentModes: Array(1) },
    { proposedEffectiveAt: "2027-02-30T10:00:00Z" }, { proposedEffectiveAt: "2027-01-01T10:00:00.0000001Z" },
    { proposedEffectiveAt: "2027-01-01T10:00:00.0000010001Z" }, { proposedEffectiveAt: "2027-01-01T10:00:00+02:60" },
    { proposedEffectiveAt: "9999-12-31T23:59:59-01:00" }, { proposedEffectiveAt: "0001-01-01T01:00:00+01:00" },
    { collector: "OTHER" }, { storeRelation: "DIRECT" }, { reason: "مقترح\nملغى" },
  ];
  for (const change of changes) {
    await assert.rejects(sdk.recordIsolatedFinanceAgreementProposal(origin, token, store, { ...proposal, ...change }, signal),
      error => error instanceof sdk.WltProposalError && error.outcome === "NOT_SENT" && error.status === 400);
  }
  const { subscriptionAmountYer, ...rest } = proposal;
  const inheritedAmount = Object.assign(Object.create({ subscriptionAmountYer }), rest);
  await assert.rejects(sdk.recordIsolatedFinanceAgreementProposal(origin, token, store, inheritedAmount, signal),
    error => error.outcome === "NOT_SENT");
  await assert.rejects(sdk.recordIsolatedFinanceAgreementProposal(origin, token, store, proposal, AbortSignal.abort()),
    error => error.outcome === "NOT_SENT");
  assert.equal(request.mock.callCount(), 0);
});

test("Finance proposal distinguishes the owner rejection from mismatched or unknown results", async t => {
  const signal = new AbortController().signal;
  for (const [value, status, outcome] of [
    [{ error: "PROPOSAL_CONFLICT" }, 409, "REJECTED"],
    [{ error: "FORBIDDEN" }, 403, "REJECTED"],
    [{ error: "DECISION_CONFLICT" }, 409, "UNCONFIRMED"],
    [{ error: "PROPOSAL_UNCONFIRMED" }, 503, "UNCONFIRMED"],
    [{ ...proposed, storeId: "store-b" }, 200, "UNCONFIRMED"],
    [{ ...proposed, version: 2 }, 200, "UNCONFIRMED"],
    [{ ...proposed, operationId: "proposal-0002" }, 200, "UNCONFIRMED"],
    [{ ...proposed, state: "ACTIVE" }, 200, "UNCONFIRMED"],
    [{ ...proposed, extra: true }, 200, "UNCONFIRMED"],
  ]) {
    t.mock.method(globalThis, "fetch", async () => reply(value, status));
    await assert.rejects(sdk.recordIsolatedFinanceAgreementProposal(origin, token, store, proposal, signal),
      error => error instanceof sdk.WltProposalError && error.outcome === outcome);
    t.mock.restoreAll();
  }
});

test("isolated SDK exposes both exact decision routes, never retries automatically", async t => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push([String(url), options]);
    return reply({ ...receipt, state: calls.length === 1 ? "RECORDED" : "REPLAYED" });
  });
  assert.deepEqual(await sdk.recordIsolatedMerchantAgreementDecision(origin, token, store, input, new AbortController().signal), receipt);
  const finance = { ...input, decision: "FINANCE_APPROVED" };
  assert.equal((await sdk.recordIsolatedFinanceAgreementDecision(origin, token, store, finance, new AbortController().signal)).state, "REPLAYED");
  assert.deepEqual(calls.map(([url]) => url), [
    origin + "/v1/merchants/stores/store-a/commercial-agreement/decisions",
    origin + "/v1/operators/stores/store-a/commercial-agreement/decisions",
  ]);
  assert.equal(calls[0][1].method, "POST");
  assert.equal(calls[0][1].credentials, "omit");
  assert.equal(calls[0][1].redirect, "error");
  assert.equal(calls[0][1].headers.Authorization, "Bearer " + token);
  assert.deepEqual(JSON.parse(calls[0][1].body), input);
  assert.deepEqual(JSON.parse(calls[1][1].body), finance);
});

test("configured Android host loopback admits only Merchant consent, with the same exact request and receipt", async t => {
  const bridge = "http://10.0.2.2:3203";
  assert.equal(sdk.isolatedNativeWltOrigin("android", false, "http://10.0.2.2:3201", bridge, true), bridge);
  const request = t.mock.method(globalThis, "fetch", async () => reply(receipt));
  const signal = AbortSignal.timeout(2000);
  assert.deepEqual(await sdk.recordIsolatedMerchantAgreementDecision(bridge, token, store, input, signal), receipt);
  assert.equal(request.mock.callCount(), 1);
  const [url, options] = request.mock.calls[0].arguments;
  assert.equal(String(url), bridge + "/v1/merchants/stores/store-a/commercial-agreement/decisions");
  assert.equal(options.headers.Authorization, "Bearer " + token);
  assert.equal(options.redirect, "error");
  assert.equal(options.credentials, "omit");
  assert.deepEqual(JSON.parse(options.body), input);
  await assert.rejects(sdk.recordIsolatedFinanceAgreementProposal(bridge, token, store, proposal, signal),
    { outcome: "NOT_SENT", status: 503 });
  await assert.rejects(sdk.recordIsolatedFinanceAgreementDecision(bridge, token, store, { ...input, decision: "FINANCE_APPROVED" }, signal),
    { outcome: "NOT_SENT", status: 503 });
  assert.equal(request.mock.callCount(), 1);
});

test("connected Android Merchant consent uses the same admitted WLT owner as reads", async t => {
  const hostIdentity = "http://127.0.0.1:3211";
  const hostWallet = "http://127.0.0.1:3213";
  const origin = sdk.isolatedNativeWltOrigin("android", true, hostIdentity, hostWallet, true);
  assert.equal(origin, hostWallet);
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    requests.push([String(url), options]);
    return reply(options.method === "GET" ? { storeId: store, proposal: null } : receipt);
  });
  const signal = AbortSignal.timeout(2000);
  assert.deepEqual(await sdk.readOwnedMerchantCommercialAgreementReview(origin, token, store, signal), { storeId: store, proposal: null });
  assert.deepEqual(await sdk.recordIsolatedMerchantAgreementDecision(origin, token, store, input, signal), receipt);
  assert.deepEqual(requests.map(([url, options]) => [url, options.method]), [
    [hostWallet + "/v1/merchants/stores/store-a/commercial-agreement", "GET"],
    [hostWallet + "/v1/merchants/stores/store-a/commercial-agreement/decisions", "POST"],
  ]);
  for (const [, options] of requests) {
    assert.equal(options.credentials, "omit");
    assert.equal(options.redirect, "error");
    assert.equal(options.headers.Authorization, "Bearer " + token);
  }
  assert.deepEqual(JSON.parse(requests[1][1].body), input);
  assert.equal(sdk.isolatedNativeWltOrigin("android", true, hostIdentity, "http://127.0.0.1:3212", true), null);
  assert.equal(sdk.isolatedNativeWltOrigin("android", true, hostIdentity, hostWallet, false), null);
});

test("invalid local configuration, role, fields and pre-abort dispatch nothing", async t => {
  const request = t.mock.method(globalThis, "fetch", async () => assert.fail("must not dispatch"));
  const signal = new AbortController().signal;
  for (const [host, bearer, id, body] of [
    ["http://10.0.2.3:3203",token,store,input], ["http://10.0.2.2:65536",token,store,input], ["http://10.0.2.2:03203",token,store,input], ["https://example.com",token,store,input],
    [origin,"invalid",store,input], [origin,token,"../store",input],
    [origin,token,store,{...input,version:0}], [origin,token,store,{...input,version:2.5}],
    [origin,token,store,{...input,reason:" "}], [origin,token,store,{...input,reason:"bad\nreason"}],
    [origin,token,store,{...input,decision:"FINANCE_APPROVED"}],
    [origin,token,store,{...input,actorId:"other"}], [origin,token,store,{...input,operationId:"short"}],
  ]) await assert.rejects(sdk.recordIsolatedMerchantAgreementDecision(host,bearer,id,body,signal));
  const stopped = new AbortController(); stopped.abort();
  await assert.rejects(sdk.recordIsolatedMerchantAgreementDecision(origin,token,store,input,stopped.signal));
  assert.equal(request.mock.callCount(),0);
});

test("exact owner receipt is mandatory; malformed or ambiguous outcome requires same identity", async t => {
  for (const bad of [
    {...receipt,storeId:"store-b"}, {...receipt,version:3}, {...receipt,proposalOperationId:"proposal-0003"},
    {...receipt,operationId:"decision-0003"}, {...receipt,state:"ACTIVE"}, {...receipt,extra:true},
  ]) {
    t.mock.method(globalThis,"fetch",async()=>reply(bad));
    await assert.rejects(sdk.recordIsolatedMerchantAgreementDecision(origin,token,store,input,new AbortController().signal),
      e => e.outcome === "UNCONFIRMED" && e.status === 503);
    t.mock.restoreAll();
  }
  for(const [status,code] of [[400,"INVALID_REQUEST"],[401,"UNAUTHORIZED"],[403,"FORBIDDEN"],[409,"DECISION_CONFLICT"]]){
    t.mock.method(globalThis,"fetch",async()=>reply({error:code},status));
    await assert.rejects(sdk.recordIsolatedMerchantAgreementDecision(origin,token,store,input,new AbortController().signal),
      e=>e.outcome==="REJECTED" && e.status===status);
    t.mock.restoreAll();
  }
  for (const value of [reply({error:"OTHER"},409),reply({error:"DECISION_UNCONFIRMED"},503),
    new Response(JSON.stringify({error:"DECISION_CONFLICT"}),{status:409})]){
    t.mock.method(globalThis,"fetch",async()=>value);
    await assert.rejects(sdk.recordIsolatedMerchantAgreementDecision(origin,token,store,input,new AbortController().signal),
      e=>e.outcome==="UNCONFIRMED");
    t.mock.restoreAll();
  }
});

for (const [label, send, terms, saved] of [
  ["decision", sdk.recordIsolatedMerchantAgreementDecision, input, receipt],
  ["proposal", sdk.recordIsolatedFinanceAgreementProposal, proposal, proposed],
]) test("real loopback loss leaves the " + label + " unconfirmed and permits replay of the same operation", async () => {
  const requests = [];
  const server = createServer((req,res)=>{
    let body="";req.setEncoding("utf8");req.on("data",chunk=>body+=chunk);
    req.on("end",()=>{
      requests.push({path:req.url,body:JSON.parse(body)});
      if(requests.length===1){res.destroy();return;}
      res.writeHead(200,{"Content-Type":"application/json","Cache-Control":"no-store"});
      res.end(JSON.stringify({...saved,state:"REPLAYED"}));
    });
  });
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  try{
    const address="http://127.0.0.1:"+server.address().port;
    await assert.rejects(send(address,token,store,terms,new AbortController().signal),
      e=>e.outcome==="UNCONFIRMED");
    assert.equal(requests.length,1);
    assert.equal((await send(address,token,store,terms,new AbortController().signal)).state,"REPLAYED");
    assert.equal(requests.length,2);
    assert.deepEqual(requests[0],requests[1]);
  }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});

test("cancelling a dispatched decision is unconfirmed and a detached reply never succeeds", async t => {
  const controller = new AbortController();
  let resolveLate, observedSignal;
  const entered = new Promise(resolve => {
    t.mock.method(globalThis, "fetch", async (_url, options) => {
      observedSignal = options.signal;
      resolve();
      return new Promise(done => { resolveLate = done; });
    });
  });
  const pending = sdk.recordIsolatedMerchantAgreementDecision(origin,token,store,input,controller.signal);
  await entered;
  controller.abort();
  await assert.rejects(pending,e=>e.outcome==="UNCONFIRMED"&&e.status===503);
  assert.equal(observedSignal.aborted,true);
  let cancelled = false;
  resolveLate(new Response(new ReadableStream({cancel(){cancelled=true;}}),{
    headers:{"Content-Type":"application/json","Cache-Control":"no-store"},
  }));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(cancelled,true);
  assert.equal(globalThis.fetch.mock.callCount(),1);
});


test("isolated commands share primitive connection admission and preserve NOT_SENT", async t => {
  const signal = AbortSignal.timeout(2000);
  const request = t.mock.method(globalThis, "fetch", async () => assert.fail("invalid connection dispatched"));
  let coercions = 0;
  const changing = { toString() { coercions++; return origin; } };
  const credential = { toString() { coercions++; return token; } };
  const commands = [
    (base, bearer) => sdk.recordIsolatedFinanceAgreementProposal(base, bearer, store, proposal, signal),
    (base, bearer) => sdk.recordIsolatedMerchantAgreementDecision(base, bearer, store, input, signal),
    (base, bearer) => sdk.recordIsolatedFinanceAgreementDecision(base, bearer, store, { ...input, decision: "FINANCE_APPROVED" }, signal),
  ];
  for (const invoke of commands) {
    for (const base of [null, [origin], new String(origin), changing, "http://10.0.2.3:3203", "http://10.0.2.2:3203/"]) {
      await assert.rejects(() => invoke(base, token), { outcome: "NOT_SENT", status: 503 });
    }
    for (const bearer of [null, [token], new String(token), credential, token + "\n"]) {
      await assert.rejects(() => invoke(origin, bearer), { outcome: "NOT_SENT", status: 401 });
    }
  }
  assert.equal(coercions, 0);
  assert.equal(request.mock.callCount(), 0);
});

test("exact wire integer command receipts cannot confirm a rounded version", async () => {
  for (const [send, terms, saved] of [
    [sdk.recordIsolatedMerchantAgreementDecision, input, receipt],
    [sdk.recordIsolatedFinanceAgreementDecision, { ...input, decision: "FINANCE_APPROVED" }, receipt],
    [sdk.recordIsolatedFinanceAgreementProposal, proposal, proposed],
  ]) {
    let body = JSON.stringify(saved).replace('"version":' + saved.version, '"version":' + saved.version + '.00000000000000001');
    const requests = [];
    const owner = createServer((req, res) => {
      let data = "";
      req.setEncoding("utf8");
      req.on("data", chunk => { data += chunk; });
      req.on("end", () => {
        requests.push({ path: req.url, body: JSON.parse(data) });
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(body);
      });
    });
    await new Promise((resolve, reject) => { owner.once("error", reject); owner.listen(0, "127.0.0.1", resolve); });
    try {
      const address = "http://127.0.0.1:" + owner.address().port;
      const call = () => send(address, token, store, terms, AbortSignal.timeout(2000));
      await assert.rejects(call, { outcome: "UNCONFIRMED", status: 503 });
      assert.equal(requests.length, 1);
      body = JSON.stringify({ ...saved, state: "REPLAYED" });
      assert.deepEqual(await call(), { ...saved, state: "REPLAYED" });
      assert.equal(requests.length, 2);
      assert.deepEqual(requests[0], requests[1]);
    } finally {
      owner.closeAllConnections();
      await new Promise(resolve => owner.close(resolve));
    }
  }
});

test("agreement commands reject non-JSON own properties before transport", async t => {
  let reads = 0;
  const request = t.mock.method(globalThis, "fetch", async () => reply(proposed));
  const accessor = { ...proposal, get reason() { reads++; return proposal.reason; } };
  const hidden = Object.defineProperty({ ...proposal }, "hidden", { value: true });
  const symbolic = { ...input, [Symbol("hidden")]: true };
  for (const terms of [accessor, hidden]) {
    await assert.rejects(sdk.recordIsolatedFinanceAgreementProposal(origin, token, store, terms, AbortSignal.timeout(2000)),
      { outcome: "NOT_SENT", status: 400 });
  }
  await assert.rejects(sdk.recordIsolatedMerchantAgreementDecision(origin, token, store, symbolic, AbortSignal.timeout(2000)),
    { outcome: "NOT_SENT", status: 400 });
  assert.equal(reads, 0);
  assert.equal(request.mock.callCount(), 0);
});

test("proposal refuses non-JSON fulfillment arrays before sending financial terms", async t => {
  let invoked = 0;
  const iterator = ["CUSTOMER_PICKUP"];
  iterator[Symbol.iterator] = function* () { invoked++; yield "PARTNER_CAPTAIN"; };
  const accessor = ["CUSTOMER_PICKUP"];
  Object.defineProperty(accessor, "0", { get() { invoked++; return "PARTNER_CAPTAIN"; } });
  const inherited = Array(1);
  Object.setPrototypeOf(inherited, Object.assign(Object.create(Array.prototype), { 0: "CUSTOMER_PICKUP" }));
  const request = t.mock.method(globalThis, "fetch", async () => reply(proposed));
  for (const fulfillmentModes of [iterator, accessor, inherited, Object.assign(["CUSTOMER_PICKUP"], { extra: true })]) {
    await assert.rejects(sdk.recordIsolatedFinanceAgreementProposal(origin, token, store, { ...proposal, fulfillmentModes }, AbortSignal.timeout(2000)), { outcome: "NOT_SENT", status: 400 });
  }
  assert.equal(invoked, 0);
  assert.equal(request.mock.callCount(), 0);
  assert.deepEqual(await sdk.recordIsolatedFinanceAgreementProposal(origin, token, store, proposal, AbortSignal.timeout(2000)), proposed);
  assert.deepEqual(JSON.parse(request.mock.calls[0].arguments[1].body), proposal);
});

test("native agreement commands cancelled before the queued wire dispatch are NOT_SENT", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => assert.fail("cancelled command dispatched"));
  for (const run of [
    signal => sdk.recordIsolatedMerchantAgreementDecision(origin, token, store, input, signal),
    signal => sdk.recordIsolatedFinanceAgreementProposal(origin, token, store, proposal, signal),
    signal => sdk.recordIsolatedFinanceAgreementDecision(origin, token, store, { ...input, decision: "FINANCE_APPROVED" }, signal),
  ]) {
    const controller = new AbortController();
    const pending = run(controller.signal);
    controller.abort();
    await assert.rejects(pending, { outcome: "NOT_SENT" });
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("agreement recovery admits a detached exact fingerprint sequence before claiming persisted identity", async () => {
  const fingerprint = "a".repeat(64), alias = "b".repeat(64);
  const id = "6408a285-10ac-4657-be4f-000000000001";
  const saved = alias + ":" + id;
  let invoked = 0, allocations = 0;
  const create = () => { allocations++; return id; };
  const sparse = [fingerprint, alias, alias];
  delete sparse[1];
  const accessor = [fingerprint, alias];
  Object.defineProperty(accessor, "1", { enumerable: true, get() { invoked++; return alias; } });
  const auxiliary = Object.assign([fingerprint, alias], { extra: true });
  const custom = Object.assign([fingerprint, "not-a-fingerprint"], {
    every() { invoked++; return true; },
    includes() { invoked++; return true; },
  });
  const inherited = [fingerprint, alias];
  delete inherited[1];
  Object.setPrototypeOf(inherited, Object.assign(Object.create(Array.prototype), { 1: alias }));
  for (const invalid of [sparse, accessor, auxiliary, custom, inherited, null, {}]) {
    for (const stored of [saved, null]) {
      assert.deepEqual(await sdk.claimAgreementRecovery(invalid, create,
        async () => assert.fail("invalid sequence read storage " + stored), async () => assert.fail("wrote"), () => true),
        { outcome: "UNCONFIRMED" });
    }
  }
  assert.equal(invoked, 0);
  assert.equal(allocations, 0);
  assert.deepEqual(await sdk.claimAgreementRecovery(Object.freeze([fingerprint, alias]), create,
    async () => saved, async () => assert.fail("rewrote historical record"), () => true), { outcome: "CONFIRMED", operationId: id });
  assert.equal(allocations, 0);
  let stored = null;
  assert.deepEqual(await sdk.claimAgreementRecovery(Object.freeze([fingerprint, alias]), create,
    async () => stored, async value => { stored = value; }, () => true), { outcome: "CONFIRMED", operationId: id });
  assert.equal(stored, fingerprint + ":" + id);
  assert.equal(allocations, 1);
});

test("agreement recovery retains the initiating fingerprint set through asynchronous storage", async () => {
  const fingerprint = "a".repeat(64), other = "b".repeat(64);
  const id = "6408a285-10ac-4657-be4f-000000000001";
  const foreign = other + ":" + id;
  const original = fingerprint + ":" + id;
  const candidates = [fingerprint];
  let reads = 0, writes = 0, allocations = 0, stored = foreign;
  const claim = () => sdk.claimAgreementRecovery(candidates,
    () => { allocations++; return id; },
    async () => { reads++; candidates[0] = other; return stored; },
    async value => { writes++; stored = value; }, () => true);
  assert.deepEqual(await claim(), { outcome: "UNCONFIRMED" });
  assert.equal(stored, foreign);
  assert.equal(allocations, 0);
  assert.equal(writes, 0);
  candidates[0] = fingerprint;
  stored = null;
  const created = await claim();
  assert.deepEqual(created, { outcome: "CONFIRMED", operationId: id });
  assert.equal(stored, original);
  assert.equal(allocations, 1);
  assert.equal(writes, 1);
  assert.ok(Object.isFrozen(created));
  candidates[0] = fingerprint;
  assert.deepEqual(await claim(), created);
  assert.equal(allocations, 1);
  assert.equal(writes, 1);
  let getters = 0;
  const invalid = [fingerprint];
  Object.defineProperty(invalid, "0", { enumerable: true, get() { getters++; return fingerprint; } });
  const previousReads = reads;
  assert.deepEqual(await sdk.claimAgreementRecovery(invalid, () => assert.fail("allocated"),
    async () => { reads++; return original; }, async () => assert.fail("wrote"), () => true),
    { outcome: "UNCONFIRMED" });
  assert.equal(getters, 0);
  assert.equal(reads, previousReads);
  assert.deepEqual(await sdk.claimAgreementRecovery([fingerprint], () => assert.fail("allocated"),
    async () => assert.fail("read without admission"), async () => assert.fail("wrote"), () => false),
    { outcome: "NOT_ADMITTED" });
  assert.ok(Object.isFrozen(await sdk.claimAgreementRecovery([fingerprint], () => assert.fail("allocated"),
    async () => original, async () => assert.fail("wrote"), () => true)));
});

test("native agreement commands consume only the canonical request admission", async t => {
  const admission = await import("./request-admission.ts");
  assert.equal(Object.hasOwn(admission, "admitAgreementCommandConnection"), false);
  const request = t.mock.method(globalThis, "fetch", async () => assert.fail("invalid command dispatched"));
  const signal = AbortSignal.timeout(2000);
  for (const [host, bearer, body, status] of [
    [origin, "invalid", input, 401],
    ["http://10.0.2.3:3203", token, input, 503],
    [origin, token, { ...input, version: 0 }, 400],
    [origin, "invalid", { ...input, version: 0 }, 400],
  ]) {
    await assert.rejects(sdk.recordIsolatedMerchantAgreementDecision(host, bearer, store, body, signal),
      { outcome: "NOT_SENT", status });
  }
  assert.equal(request.mock.callCount(), 0);
});


test("agreement recovery never starts a new storage effect after its admission ends", async t => {
  const fingerprint = "a".repeat(64);
  const id = "6408a285-10ac-4657-be4f-000000000001";
  const record = fingerprint + ":" + id;
  for (const [phase, expectedReads, expectedWrites, expectedAllocations] of [
    ["initial", 0, 0, 0],
    ["nonboolean", 0, 0, 0],
    ["first-read", 1, 0, 0],
    ["allocation", 1, 0, 1],
    ["invalid-allocation", 1, 0, 1],
    ["second-read", 2, 0, 1],
    ["write", 2, 1, 1],
    ["readback", 3, 1, 1],
    ["current", 3, 1, 1],
    ["historical", 3, 0, 0],
  ]) {
    await t.test(phase, async () => {
      let admitted = phase === "initial" ? false : phase === "nonboolean" ? "yes" : true;
      let reads = 0, writes = 0, allocations = 0, stored = phase === "historical" ? record : null;
      const result = await sdk.claimAgreementRecovery([fingerprint], () => {
        allocations++;
        if (phase === "allocation" || phase === "invalid-allocation") admitted = false;
        return phase === "invalid-allocation" ? "bad" : id;
      }, async () => {
        reads++;
        if (phase === ["first-read", "second-read", "readback"][reads - 1]) admitted = false;
        return stored;
      }, async value => {
        writes++;
        stored = value;
        if (phase === "write") admitted = false;
      }, () => admitted);
      assert.deepEqual(result, phase === "current" || phase === "historical"
        ? { outcome: "CONFIRMED", operationId: id }
        : { outcome: "NOT_ADMITTED" });
      assert.deepEqual([reads, writes, allocations], [expectedReads, expectedWrites, expectedAllocations]);
      assert.equal(stored, expectedWrites || phase === "historical" ? record : null);
    });
  }
});
