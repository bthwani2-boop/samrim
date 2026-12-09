import assert from "node:assert/strict";
import { test } from "node:test";
import { prepareFinanceAgreementProposal } from "./agreement-command-input.ts";
import { createBrowserFinanceAgreement, createBrowserMerchantAgreement } from "./isolated-agreement-command.ts";
import { readBrowserOwner, requestIsolatedAgreementCommand } from "./transport.ts";

const identity = "http://identity.bthwani.localhost:3211";
const wlt = "http://wlt.bthwani.localhost:3213";
const familyId = "12345678-1234-4234-8234-123456789abc";
const replacement = "12345678-1234-4234-8234-123456789abd";
const actorId = "merchant-a";
const grant = Buffer.alloc(68, 7).toString("base64url");
const native = Buffer.alloc(32, 8).toString("base64url");
const signal = () => new AbortController().signal;
const storeId = "store-a";
const path = "/v1/merchants/stores/store-a/commercial-agreement";
const command = { version: 1, proposalOperationId: "proposal-001", operationId: "decision-001", decision: "ACCEPTED", reason: "accepted" };
const receipt = { storeId, version: 1, proposalOperationId: "proposal-001", operationId: "decision-001", state: "RECORDED" };
const json = (value, status = 200, headers = {}) => Response.json(value, { status, headers: { "Cache-Control": "no-store", ...headers } });

function setup(t, role = "merchant") {
  const old = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: role === "operator" ? "http://localhost:13000" : "http://merchant.bthwani.localhost:8082" } });
  t.after(() => old ? Object.defineProperty(globalThis, "location", old) : Reflect.deleteProperty(globalThis, "location"));
  return { actorId: role === "operator" ? "operator-a" : actorId, role, familyId, sessionExpiresAt: new Date(Date.now() + 60000).toISOString() };
}

test("Merchant browser uses exact grants, same immutable decision and current family", async t => {
  const session = setup(t);
  let currentFamily = familyId, mode = "valid", allowed = true, renew = false;
  const operations = [], writes = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const address = String(url);
    if (address === identity + "/v1/browser/sessions/current") {
      assert.equal(init.credentials, "include");
      return json({ enabled: true, renewalRequired: renew, session: { actorId, role: "merchant", sessionExpiresAt: session.sessionExpiresAt }, familyId: currentFamily });
    }
    if (address === identity + "/v1/browser/sessions/owner-grant") {
      operations.push(init.headers["X-Bthwani-Owner-Operation"]);
      assert.equal(init.headers["X-Session-Context"], "merchant:" + actorId + ":" + familyId);
      if (mode === "withdraw") allowed = false;
      return json({ grant, expiresAt: new Date(Date.now() + 15000).toISOString() });
    }
    assert.equal(init.credentials, "omit");
    assert.equal(init.headers.Authorization, "Bearer " + grant);
    assert.equal(init.redirect, "error");
    if (address === wlt + path) {
      assert.equal(init.method, "GET");
      if (mode === "renew-read") renew = true;
      return json({ storeId, proposal: null });
    }
    assert.equal(address, wlt + path + "/decisions");
    assert.equal(init.method, "POST");
    writes.push(JSON.parse(init.body));
    if (mode === "lost") throw new Error("response lost");
    if (mode === "replaced") currentFamily = replacement;
    if (mode === "renew-write") renew = true;
    if (mode === "conflict") return json({ error: "DECISION_CONFLICT" }, 409);
    return json({ ...receipt, state: mode === "retry" ? "REPLAYED" : "RECORDED" });
  });
  const owner = createBrowserMerchantAgreement(identity, wlt, session);
  const readback = await owner.review(storeId, signal());
  assert.deepEqual(readback.value, { storeId, proposal: null });
  assert.equal(readback.expiresAt, Date.parse(session.sessionExpiresAt));
  const decide = () => owner.decide(storeId, command, signal(), () => allowed);
  assert.deepEqual(await decide(), receipt);
  mode = "lost";
  await assert.rejects(decide(), { outcome: "UNCONFIRMED" });
  mode = "retry";
  assert.equal((await decide()).state, "REPLAYED");
  assert.deepEqual(writes, [command, command, command]);
  mode = "conflict";
  await assert.rejects(decide(), { outcome: "REJECTED", status: 409 });
  mode = "withdraw";
  await assert.rejects(decide(), { outcome: "NOT_SENT" });
  assert.equal(writes.length, 4);
  allowed = true;
  mode = "renew-read";
  await assert.rejects(owner.review(storeId, signal()), { name: "IdentityClientError", status: 401, code: "UNAUTHORIZED" });
  renew = false;
  mode = "renew-write";
  await assert.rejects(decide(), { outcome: "UNCONFIRMED" });
  renew = false;
  mode = "replaced";
  await assert.rejects(decide(), { outcome: "UNCONFIRMED" });
  const sent = writes.length;
  await assert.rejects(decide(), { outcome: "NOT_SENT" });
  assert.equal(writes.length, sent);
  assert.deepEqual(operations, [
    "getOwnedMerchantCommercialAgreementReview",
    ...Array(5).fill("recordIsolatedMerchantAgreementDecision"),
    "getOwnedMerchantCommercialAgreementReview",
    "recordIsolatedMerchantAgreementDecision",
    "recordIsolatedMerchantAgreementDecision",
  ]);
});

test("Merchant browser rejects unauthorized route and native token before financial dispatch", async t => {
  setup(t);
  t.mock.method(globalThis, "fetch", async () => assert.fail("invalid financial request dispatched"));
  await assert.rejects(requestIsolatedAgreementCommand(wlt, native, path + "/decisions", JSON.stringify(command), signal(), (status, value) => ({ status, value }), "merchant"), { status: 401 });
  await assert.rejects(requestIsolatedAgreementCommand(wlt, grant, "/v1/operators/stores/store-a/commercial-agreement/decisions", JSON.stringify(command), signal(), (status, value) => ({ status, value }), "merchant"), { status: 403 });
  await assert.rejects(readBrowserOwner(wlt, grant, "merchant", "/v1/wallets/me", signal(), value => value), { status: 403 });
  await assert.rejects(createBrowserMerchantAgreement(identity, "http://127.0.0.1:3213", setup(t)).decide(storeId, command, signal(), () => true), { outcome: "NOT_SENT" });
});

test("Finance browser uses the same owner agreement engine for review, proposal and decision", async t => {
  const session = setup(t, "operator");
  const operator = session.actorId;
  const route = "/v1/operators/stores/store-a/commercial-agreement";
  const proposal = {
    expectedVersion: 0, operationId: "proposal-0001", feeModel: "COMMISSION", collector: "STORE_MANAGED",
    commissionBasisPoints: 150, fulfillmentModes: ["CUSTOMER_PICKUP"],
    proposedEffectiveAt: "2027-01-01T00:00:00Z", reason: "propose",
  };
  const decision = { ...command, proposalOperationId: proposal.operationId, decision: "FINANCE_APPROVED" };
  const proposed = { storeId, version: 1, operationId: proposal.operationId, state: "RECORDED" };
  const decided = { ...receipt, proposalOperationId: proposal.operationId };
  const prepared = prepareFinanceAgreementProposal(proposal);
  assert.ok(Object.isFrozen(prepared) && Object.isFrozen(prepared.fulfillmentModes));
  let currentFamily = familyId, mode = "normal", allowed = true, renew = false;
  const operations = [], writes = [];
  t.mock.method(globalThis, "fetch", async (raw, init) => {
    const url = String(raw);
    if (url === identity + "/v1/browser/sessions/current") {
      assert.equal(init.credentials, "include");
      return json({ enabled: true, renewalRequired: renew, session: {
        actorId: operator, role: "operator", sessionExpiresAt: session.sessionExpiresAt,
      }, familyId: currentFamily });
    }
    if (url === identity + "/v1/browser/sessions/owner-grant") {
      const operation = init.headers["X-Bthwani-Owner-Operation"];
      operations.push(operation);
      assert.equal(init.headers["X-Session-Context"], "operator:" + operator + ":" + familyId);
      if (mode === "denied") return json({ error: "FORBIDDEN" }, 403);
      if (mode === "withdraw") allowed = false;
      return json({ grant, expiresAt: new Date(Date.now() + 15000).toISOString() });
    }
    assert.equal(init.credentials, "omit");
    assert.equal(init.headers.Authorization, "Bearer " + grant);
    assert.equal(init.redirect, "error");
    if (url === wlt + route) {
      assert.equal(init.method, "GET");
      if (mode === "renew-read") renew = true;
      if (mode === "replace-read") {
        currentFamily = replacement;
        return json({ error: "FORBIDDEN" }, 403);
      }
      return json({ storeId, proposal: null });
    }
    assert.equal(init.method, "POST");
    assert.ok([wlt + route + "/proposals", wlt + route + "/decisions"].includes(url));
    writes.push(JSON.parse(init.body));
    if (mode === "lost") throw Error("response lost");
    if (mode === "replace-write") currentFamily = replacement;
    if (mode === "renew-write") renew = true;
    if (mode === "conflict") return json({ error: url.endsWith("proposals") ? "PROPOSAL_CONFLICT" : "DECISION_CONFLICT" }, 409);
    return json({ ...(url.endsWith("proposals") ? proposed : decided), state: mode === "retry" ? "REPLAYED" : "RECORDED" });
  });
  const owner = createBrowserFinanceAgreement(identity, wlt, session);
  const readback = await owner.review(storeId, signal());
  assert.deepEqual(readback.value, { storeId, proposal: null });
  assert.equal(readback.expiresAt, Date.parse(session.sessionExpiresAt));
  const propose = () => owner.propose(storeId, proposal, signal(), () => allowed);
  const decide = () => owner.decide(storeId, decision, signal(), () => allowed);
  assert.deepEqual(await propose(), proposed);
  assert.deepEqual(await decide(), decided);
  mode = "lost";
  await assert.rejects(propose(), { outcome: "UNCONFIRMED" });
  mode = "retry";
  assert.equal((await propose()).state, "REPLAYED");
  assert.deepEqual(writes, [proposal, decision, proposal, proposal]);
  mode = "conflict";
  await assert.rejects(propose(), { outcome: "REJECTED", status: 409 });
  await assert.rejects(decide(), { outcome: "REJECTED", status: 409 });
  mode = "denied";
  await assert.rejects(propose(), { outcome: "NOT_SENT" });
  mode = "withdraw";
  await assert.rejects(decide(), { outcome: "NOT_SENT" });
  assert.equal(writes.length, 6);
  allowed = true;
  mode = "renew-read";
  await assert.rejects(owner.review(storeId, signal()), { name: "IdentityClientError", status: 401, code: "UNAUTHORIZED" });
  renew = false;
  mode = "renew-write";
  await assert.rejects(propose(), { outcome: "UNCONFIRMED" });
  renew = false;
  await assert.rejects(decide(), { outcome: "UNCONFIRMED" });
  renew = false;
  mode = "replace-write";
  await assert.rejects(decide(), { outcome: "UNCONFIRMED" });
  const sent = writes.length;
  await assert.rejects(decide(), { outcome: "NOT_SENT" });
  assert.equal(writes.length, sent);
  currentFamily = familyId;
  mode = "replace-read";
  await assert.rejects(owner.review(storeId, signal()), { code: "SESSION_CONTEXT_CHANGED" });
  assert.deepEqual(operations.slice(0,3), ["getOperatorCommercialAgreementReview", "recordIsolatedFinanceAgreementProposal", "recordIsolatedFinanceAgreementDecision"]);
});

test("Finance browser rejects unrelated routes, wrong roles and native credentials", async t => {
  const session = setup(t, "operator");
  t.mock.method(globalThis, "fetch", async () => assert.fail("invalid Finance request dispatched"));
  const route = "/v1/operators/stores/store-a/commercial-agreement";
  await assert.rejects(requestIsolatedAgreementCommand(wlt, native, route + "/decisions", JSON.stringify(command), signal(), (status, value) => ({ status, value }), "operator"), { status: 401 });
  await assert.rejects(requestIsolatedAgreementCommand(wlt, grant, path + "/decisions", JSON.stringify(command), signal(), (status, value) => ({ status, value }), "operator"), { status: 403 });
  await assert.rejects(readBrowserOwner(wlt, grant, "operator", "/v1/wallets/me", signal(), value => value), { status: 403 });
  assert.throws(() => createBrowserFinanceAgreement(identity, wlt, {...session, role: "merchant"}), { status: 401 });
  await assert.rejects(createBrowserFinanceAgreement(identity, wlt, session).decide(storeId, command, signal(), () => true), { outcome: "NOT_SENT", status: 400 });
  globalThis.location.origin = "http://localhost:13001";
  await assert.rejects(createBrowserFinanceAgreement(identity, wlt, session).review(storeId, signal()), { status: 503 });
});

test("withdrawn command authority in the dispatch queue never reaches WLT", async t => {
  const session = setup(t);
  let allowed = true, checks = 0, writes = 0;
  t.mock.method(globalThis, "fetch", async raw => {
    const url = String(raw);
    if (url === identity + "/v1/browser/sessions/current") {
      return json({ enabled: true, renewalRequired: false, session: { actorId, role: "merchant", sessionExpiresAt: session.sessionExpiresAt }, familyId });
    }
    if (url === identity + "/v1/browser/sessions/owner-grant") {
      return json({ grant, expiresAt: new Date(Date.now() + 15000).toISOString() });
    }
    assert.equal(url, wlt + path + "/decisions");
    writes++;
    return json(receipt);
  });
  const owner = createBrowserMerchantAgreement(identity, wlt, session);
  const admitted = () => {
    if (++checks === 2) queueMicrotask(() => { allowed = false; });
    return allowed;
  };
  await assert.rejects(owner.decide(storeId, command, signal(), admitted), { outcome: "NOT_SENT" });
  assert.equal(writes, 0);
  assert.deepEqual(await owner.decide(storeId, command, signal(), () => true), receipt);
  assert.equal(writes, 1);
});

test("financial settlement never confirms after synchronous cancellation or expiry during its final admission", async t => {
  const session = setup(t);
  const originalNow = Date.now();
  let wall = originalNow, clock = 0, writes = 0, grants = 0;
  t.mock.method(Date, "now", () => wall);
  t.mock.method(performance, "now", () => clock);
  t.mock.method(globalThis, "fetch", async raw => {
    const url = String(raw);
    if (url === identity + "/v1/browser/sessions/current") {
      return json({ enabled: true, renewalRequired: false, session: { actorId, role: "merchant", sessionExpiresAt: session.sessionExpiresAt }, familyId });
    }
    if (url === identity + "/v1/browser/sessions/owner-grant") {
      grants++;
      return json({ grant, expiresAt: new Date(originalNow + 15000).toISOString() });
    }
    assert.equal(url, wlt + path + "/decisions");
    writes++;
    return json(receipt);
  });
  for (const invalidate of [
    controller => controller.abort(),
    () => { clock = 12001; },
    () => { wall = originalNow + 15001; },
    () => { wall = Date.parse(session.sessionExpiresAt) + 1; },
  ]) {
    clock = 0;
    wall = originalNow;
    // Each independent owner observation has its own receipt identity and clock.
    const owner = createBrowserMerchantAgreement(identity, wlt, { ...session });
    const controller = new AbortController();
    let checks = 0;
    await assert.rejects(owner.decide(storeId, command, controller.signal, () => {
      if (++checks === 4) invalidate(controller);
      return true;
    }), { outcome: "UNCONFIRMED" });
    assert.equal(checks, 4);
  }
  assert.equal(writes, 4);
  assert.equal(grants, 4);
});
test("financial authority cannot be extended by a backwards wall clock", async t => {
  for (const phase of ["grant-before-send", "grant-after-send", "grant-during-issue", "initial-session", "observed-session"]) {
    await t.test(phase, async t => {
      const setupSession = setup(t);
      const start = Date.now();
      let wall = start, elapsed = 0, writes = 0, checks = 0, observations = 0;
      t.mock.method(Date, "now", () => wall);
      t.mock.method(performance, "now", () => elapsed);
      const session = { ...setupSession, sessionExpiresAt: new Date(start + (phase === "initial-session" ? 2000 : 60000)).toISOString() };
      const grantExpiry = new Date(start + (phase.startsWith("grant-") ? 1000 : phase === "initial-session" ? 2000 : 10000)).toISOString();
      t.mock.method(globalThis, "fetch", async raw => {
        const url = String(raw);
        if (url === identity + "/v1/browser/sessions/current") {
          observations++;
          const observed = phase === "observed-session" && writes > 0 ? { ...session, sessionExpiresAt: new Date(start + 1000).toISOString() } : session;
          const { familyId: id, ...projection } = observed;
          return json({ enabled:true, renewalRequired:false, session:projection, familyId:id });
        }
        if (url === identity + "/v1/browser/sessions/owner-grant") {
          if (phase === "grant-during-issue") { elapsed = 1000; wall = start - 1000; }
          return json({grant, expiresAt:grantExpiry});
        }
        assert.equal(url,wlt+path+"/decisions");
        writes++;
        return json(receipt);
      });
      const owner = createBrowserMerchantAgreement(identity,wlt,session);
      const before = phase === "grant-before-send" || phase === "grant-during-issue" || phase === "initial-session";
      await assert.rejects(owner.decide(storeId,command,signal(),()=>{
        if (++checks === (before?3:4)) {
          elapsed = phase === "initial-session" ? 2000 : 1000;
          wall = start - 1000;
        }
        return true;
      }),{outcome:before?"NOT_SENT":"UNCONFIRMED"});
      assert.equal(writes,before?0:1);
      assert.ok(observations>=1);
    });
  }
});

test("browser financial expiry actively cancels pending owner requests without retry", async t => {
  for (const kind of ["read", "command", "grant-issue"]) {
    await t.test(kind, async t => {
      const original = setup(t);
      const start = Date.now();
      let elapsed = 0;
      t.mock.method(Date, "now", () => start + elapsed);
      t.mock.method(performance, "now", () => elapsed);
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const session = { ...original, sessionExpiresAt: new Date(start + (kind === "grant-issue" ? 1000 : 60000)).toISOString() };
      const expiry = new Date(start + 1000).toISOString();
      let aborted = false, requests = 0, grants = 0;
      t.mock.method(globalThis, "fetch", async (raw, init) => {
        const url = String(raw);
        if (url === identity + "/v1/browser/sessions/current") {
          const { familyId: id, ...projection } = session;
          return json({ enabled: true, renewalRequired: false, session: projection, familyId: id });
        }
        if (url === identity + "/v1/browser/sessions/owner-grant") {
          grants++;
          if (kind === "grant-issue") {
            elapsed = 1000;
            t.mock.timers.tick(1000);
            aborted = init.signal.aborted;
          }
          return json({ grant, expiresAt: expiry });
        }
        requests++;
        assert.equal(url, wlt + path + (kind === "command" ? "/decisions" : ""));
        elapsed = 1000;
        t.mock.timers.tick(1000);
        aborted = init.signal.aborted;
        return json(kind === "command" ? receipt : { storeId, proposal: null });
      });
      const owner = createBrowserMerchantAgreement(identity, wlt, session);
      if (kind === "command") {
        await assert.rejects(owner.decide(storeId, command, signal(), () => true), { outcome: "UNCONFIRMED" });
      } else {
        await assert.rejects(owner.review(storeId, signal()));
      }
      assert.equal(aborted, true, "expired authority must actively abort the pending native request");
      assert.equal(grants, 1);
      assert.equal(requests, kind === "grant-issue" ? 0 : 1);
    });
  }
});

test("all three agreement commands bind the same exact receipt in Native and Web", async t => {
  const sdk = await import("./isolated-agreement-command.ts");
  for (const kind of ["merchant", "proposal", "decision"]) {
    await t.test(kind, async t => {
      const role = kind === "merchant" ? "merchant" : "operator";
      const session = setup(t, role);
      const proposal = { expectedVersion: 7, operationId: "proposal-0008", feeModel: "COMMISSION", collector: "STORE_MANAGED",
        commissionBasisPoints: 150, fulfillmentModes: ["CUSTOMER_PICKUP"], proposedEffectiveAt: "2027-01-01T00:00:00Z", reason: "proposal" };
      const input = kind === "proposal" ? proposal : kind === "decision" ? { ...command, decision: "FINANCE_APPROVED" } : command;
      const expected = kind === "proposal" ? { storeId, version: 8, operationId: proposal.operationId, state: "RECORDED" } : receipt;
      const nativeOrigin = "http://127.0.0.1:3213";
      const owner = role === "merchant" ? sdk.createBrowserMerchantAgreement(identity,wlt,session) : sdk.createBrowserFinanceAgreement(identity,wlt,session);
      const browser = (body = input) => kind === "proposal" ? owner.propose(storeId,body,signal(),()=>true) : owner.decide(storeId,body,signal(),()=>true);
      const local = (body = input) => (kind === "proposal" ? sdk.recordIsolatedFinanceAgreementProposal : kind === "decision" ? sdk.recordIsolatedFinanceAgreementDecision : sdk.recordIsolatedMerchantAgreementDecision)(nativeOrigin,native,storeId,body,signal());
      let result = expected, mode = "receipt", grants = 0, writes = [];
      t.mock.method(globalThis,"fetch",async (raw,init)=>{
        const url=String(raw);
        if(url===identity+"/v1/browser/sessions/current"){
          const { familyId: id, ...value } = session;
          return json({enabled:true,renewalRequired:false,session:value,familyId:id});
        }
        if(url===identity+"/v1/browser/sessions/owner-grant"){
          grants++;
          return json({grant,expiresAt:new Date(Date.now()+15000).toISOString()});
        }
        const route = role === "merchant" ? path : "/v1/operators/stores/store-a/commercial-agreement";
        const suffix = kind === "proposal" ? "/proposals" : "/decisions";
        const isNative = url.startsWith(nativeOrigin);
        assert.equal(url,(isNative?nativeOrigin:wlt)+route+suffix);
        assert.equal(init.headers.Authorization,"Bearer "+(isNative?native:grant));
        assert.equal(init.credentials,"omit");
        writes.push(JSON.parse(init.body));
        if(mode==="lost")throw Error("response lost");
        if(mode==="conflict")return json({error:kind==="proposal"?"PROPOSAL_CONFLICT":"DECISION_CONFLICT"},409);
        return json(result);
      });
      assert.deepEqual(await local(), expected);
      assert.deepEqual(await browser(), expected);
      for (const bad of [{...expected,version:expected.version+1},{...expected,operationId:"other-operation"},{...expected,extra:true}]){
        result=bad;
        await assert.rejects(local(),{outcome:"UNCONFIRMED"});
        await assert.rejects(browser(),{outcome:"UNCONFIRMED"});
      }
      mode="conflict";
      await assert.rejects(local(),{outcome:"REJECTED",status:409});
      await assert.rejects(browser(),{outcome:"REJECTED",status:409});
      mode="lost";
      await assert.rejects(local(),{outcome:"UNCONFIRMED"});
      await assert.rejects(browser(),{outcome:"UNCONFIRMED"});
      assert.equal(writes.length,12);
      assert.equal(grants,6);
      for (const value of writes) assert.deepEqual(value,input);
      await assert.rejects(local({...input,extra:true}),{outcome:"NOT_SENT",status:400});
      await assert.rejects(browser({...input,extra:true}),{outcome:"NOT_SENT",status:400});
      assert.equal(writes.length,12);
      assert.equal(grants,6);
    });
  }
});

test("Native and Web review share the exact Store-bound financial projection", async t => {
  const sdk = await import("./commercial-agreement.ts");
  for (const role of ["merchant", "operator"]) {
    await t.test(role, async t => {
      const session = setup(t,role);
      const browser = role === "merchant" ? createBrowserMerchantAgreement(identity,wlt,session) : createBrowserFinanceAgreement(identity,wlt,session);
      const nativeRead = role === "merchant" ? sdk.readOwnedMerchantCommercialAgreementReview : sdk.readOperatorCommercialAgreementReview;
      const host = "http://127.0.0.1:3213";
      const route = role === "merchant" ? path : "/v1/operators/stores/store-a/commercial-agreement";
      const proposal = { version: 2, operationId: "proposal-0002", storeRelation: "DIRECT", feeModel: "SUBSCRIPTION",
        collector: "STORE_MANAGED", currency: "YER", commissionBasisPoints: null, subscriptionAmountYer: "9007199254740993",
        subscriptionPeriodDays: 30, fulfillmentModes: ["CUSTOMER_PICKUP"], proposedEffectiveAt: "2027-01-01T00:00:00Z", reviewState: "REVIEW_APPROVED_PENDING_ACTIVATION" };
      let response = {storeId, proposal}, requests = 0, grants = 0, status = 200;
      t.mock.method(globalThis,"fetch",async (raw,init)=>{
        const url=String(raw);
        if(url===identity+"/v1/browser/sessions/current"){
          const {familyId:id,...proof}=session;
          return json({enabled:true,renewalRequired:false,session:proof,familyId:id});
        }
        if(url===identity+"/v1/browser/sessions/owner-grant"){
          grants++;
          assert.equal(init.headers["X-Bthwani-Owner-Operation"],role==="merchant"?"getOwnedMerchantCommercialAgreementReview":"getOperatorCommercialAgreementReview");
          return json({grant,expiresAt:new Date(Date.now()+15000).toISOString()});
        }
        const local=url.startsWith(host);
        assert.equal(url,(local?host:wlt)+route);
        assert.equal(init.headers.Authorization,"Bearer "+(local?native:grant));
        assert.equal(init.credentials,"omit");
        assert.equal(init.method,"GET");
        requests++;
        return json(response,status);
      });
      const local=(store=storeId)=>nativeRead(host,native,store,signal());
      const web=(store=storeId)=>browser.review(store,signal());
      for(const value of [{storeId,proposal},{storeId,proposal:null}]){
        response=value;
        assert.deepEqual(await local(),value);
        const observed=await web();
        assert.deepEqual(observed.value,value);
        assert.equal(observed.expiresAt,Date.parse(session.sessionExpiresAt));
      }
      for(const value of [{storeId:"other",proposal},{storeId,proposal,extra:true},{storeId,proposal:{...proposal,reviewState:"ACTIVE"}}]){
        response=value;
        await assert.rejects(local(),{status:502});
        await assert.rejects(web(),{status:502});
      }
      status=403; response={error:"FORBIDDEN"};
      await assert.rejects(local(),{status:403});
      await assert.rejects(web(),{status:403});
      await assert.rejects(local("../wallets/me"),{status:400});
      await assert.rejects(web("../wallets/me"),{status:400});
      assert.equal(requests,12);
      assert.equal(grants,6);
    });
  }
});

test("an observed expired financial receipt cannot be re-admitted by resetting wall time", t => {
  const session = setup(t);
  let wall = Date.now(), elapsed = 0;
  t.mock.method(Date, "now", () => wall);
  t.mock.method(performance, "now", () => elapsed);
  const old = { ...session, sessionExpiresAt: new Date(wall + 500).toISOString() };
  const fetch = t.mock.method(globalThis, "fetch", async () => assert.fail("expired receipt dispatched"));
  createBrowserMerchantAgreement(identity, wlt, old);
  elapsed = 501;
  wall -= 10000;
  assert.throws(() => createBrowserMerchantAgreement(identity, wlt, old), { status: 401 });
  assert.equal(fetch.mock.callCount(), 0);
});


test("every browser agreement command requires explicit boolean admission throughout its lifetime", async t => {
  for (const operation of ["merchant-decision", "finance-decision", "finance-proposal"]) {
    for (const phase of [1, 2, 3, 4]) {
      await t.test(operation + "/" + phase, async t => {
        const merchant = operation === "merchant-decision";
        const session = setup(t, merchant ? "merchant" : "operator");
        const {familyId: family, ...projection} = session;
        const owner = merchant ? createBrowserMerchantAgreement(identity, wlt, session) : createBrowserFinanceAgreement(identity, wlt, session);
        const proposal = { expectedVersion: 0, operationId: "proposal-0001", feeModel: "COMMISSION", collector: "STORE_MANAGED", commissionBasisPoints: 150, fulfillmentModes: ["CUSTOMER_PICKUP"], proposedEffectiveAt: "2027-01-01T00:00:00Z", reason: "propose" };
        const decision = merchant ? command : {...command, decision:"FINANCE_APPROVED"};
        const result = operation === "finance-proposal" ? {storeId,version:1,operationId:proposal.operationId,state:"RECORDED"} : receipt;
        let checks = 0, grants = 0, writes = 0;
        t.mock.method(globalThis, "fetch", async (raw, init) => {
          const url = String(raw);
          if (url === identity + "/v1/browser/sessions/current") return json({enabled:true,renewalRequired:false,session:projection,familyId:family});
          if (url === identity + "/v1/browser/sessions/owner-grant") {
            grants++;
            return json({grant,expiresAt:new Date(Date.now()+15000).toISOString()});
          }
          assert.equal(init.method,"POST");
          writes++;
          return json(result);
        });
        const admitted = () => ++checks === phase ? "truthy but not admitted" : true;
        const invoke = operation === "finance-proposal"
          ? owner.propose(storeId,proposal,signal(),admitted)
          : owner.decide(storeId,decision,signal(),admitted);
        await assert.rejects(invoke,{outcome:phase === 4 ? "UNCONFIRMED" : "NOT_SENT"});
        assert.equal(checks,phase);
        assert.equal(grants,phase === 1 ? 0 : 1);
        assert.equal(writes,phase === 4 ? 1 : 0);
      });
    }
  }
});

test("financial browser settlement never confirms a receipt or denial invalidated during outer cleanup", async t => {
  for (const invalidation of ["elapsed", "rollback", "nonfinite", "cancelled"]) {
    for (const refused of [false, true]) {
      await t.test(`${invalidation}:${refused ? "denial" : "receipt"}`, async t => {
        const session = setup(t);
        const caller = new AbortController();
        let mono = 100, writes = 0, finalObservation = false, armed = false, invalidated = false;
        const start = Date.now();
        t.mock.method(Date, "now", () => start);
        t.mock.method(performance, "now", () => mono);
        const clear = globalThis.clearTimeout;
        t.mock.method(globalThis, "clearTimeout", timer => {
          clear(timer);
          if (!armed) return;
          armed = false;
          invalidated = true;
          if (invalidation === "cancelled") caller.abort();
          else mono = invalidation === "elapsed" ? 12100 : invalidation === "rollback" ? 99 : NaN;
        });
        t.mock.method(globalThis, "fetch", async (url, init) => {
          const address = String(url);
          if (address === identity + "/v1/browser/sessions/current") {
            if (writes) finalObservation = true;
            return json({ enabled: true, renewalRequired: false, session: { actorId, role: "merchant", sessionExpiresAt: session.sessionExpiresAt }, familyId });
          }
          if (address === identity + "/v1/browser/sessions/owner-grant") {
            return json({ grant, expiresAt: new Date(start + 15000).toISOString() });
          }
          assert.equal(address, wlt + path + "/decisions");
          assert.equal(init.method, "POST");
          writes++;
          return refused ? json({ error: "DECISION_CONFLICT" }, 409) : json(receipt);
        });
        const owner = createBrowserMerchantAgreement(identity, wlt, session);
        await assert.rejects(owner.decide(storeId, command, caller.signal, () => {
          if (finalObservation) armed = true;
          return true;
        }), { outcome: "UNCONFIRMED" });
        assert.equal(invalidated, true);
        assert.equal(writes, 1);
      });
    }
  }
});

test("all financial command settlements require the original presentation through final retirement", async t => {
  for (const operation of ["merchant-decision", "finance-decision", "finance-proposal"]) {
    for (const denied of [false, true]) await t.test(operation + "/" + denied, async t => {
      const merchant = operation === "merchant-decision";
      const session = setup(t, merchant ? "merchant" : "operator");
      const { familyId: family, ...proof } = session;
      const owner = merchant ? createBrowserMerchantAgreement(identity, wlt, session) : createBrowserFinanceAgreement(identity, wlt, session);
      const proposal = { expectedVersion: 0, operationId: "proposal-0001", feeModel: "COMMISSION", collector: "STORE_MANAGED",
        commissionBasisPoints: 150, fulfillmentModes: ["CUSTOMER_PICKUP"], proposedEffectiveAt: "2027-01-01T00:00:00Z", reason: "propose" };
      const decision = merchant ? command : { ...command, decision: "FINANCE_APPROVED" };
      const result = operation === "finance-proposal"
        ? { storeId, version: 1, operationId: proposal.operationId, state: "RECORDED" } : receipt;
      let observed = false, armed = false, allowed = true, writes = 0, grants = 0, retirements = 0;
      const clear = globalThis.clearTimeout;
      t.mock.method(globalThis, "clearTimeout", timer => {
        clear(timer);
        if (armed) { armed = false; allowed = false; retirements++; }
      });
      t.mock.method(globalThis, "fetch", async (raw, init) => {
        const url = String(raw);
        if (url === identity + "/v1/browser/sessions/current") {
          if (writes) observed = true;
          return json({ enabled: true, renewalRequired: false, session: proof, familyId: family });
        }
        if (url === identity + "/v1/browser/sessions/owner-grant") {
          grants++;
          return json({ grant, expiresAt: new Date(Date.now() + 15000).toISOString() });
        }
        assert.equal(init.method, "POST");
        writes++;
        return denied ? json({ error: operation === "finance-proposal" ? "PROPOSAL_CONFLICT" : "DECISION_CONFLICT" }, 409) : json(result);
      });
      const admit = () => {
        if (observed && allowed) armed = true;
        return allowed;
      };
      const invoke = operation === "finance-proposal"
        ? owner.propose(storeId, proposal, signal(), admit) : owner.decide(storeId, decision, signal(), admit);
      await assert.rejects(invoke, { outcome: "UNCONFIRMED" });
      assert.equal(writes, 1);
      assert.equal(grants, 1);
      assert.equal(retirements, 1);
    });
  }
});
