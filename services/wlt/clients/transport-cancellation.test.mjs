import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { readOwnedMerchantCommercialAgreementReview } from "./commercial-agreement.ts";
import { readCurrentCustomerOrderPaymentAllocation } from "./wallet-read.ts";

const token=Buffer.alloc(32,9).toString("base64url");
const origin="http://127.0.0.1:3203";
const agreement={storeId:"store-a",proposal:null};
const allocation={actorId:"wallet-one",checkoutId:"checkout-0001",allocation:null};
const opts={headers:{"Content-Type":"application/json","Cache-Control":"no-store"}};
// Exercise a Fetch-compatible native-shaped byte source, including UTF-8
// characters split between chunks, without depending on Node's Response.
function fragmentedReply(text, headers) {
  const bytes = Buffer.from(text);
  let offset = 0;
  const body = new ReadableStream({
    pull(controller) {
      if (offset === bytes.length) controller.close();
      else controller.enqueue(bytes.subarray(offset, ++offset));
    },
  }, { highWaterMark: 0 });
  return { status: 200, headers: new Headers(headers), body };
}
const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};};
const readAgreement=s=>readOwnedMerchantCommercialAgreementReview(origin,token,"store-a",s);
const readAllocation=s=>readCurrentCustomerOrderPaymentAllocation(origin,token,"wallet-one","checkout-0001",s);
async function outcome(p){let timer;try{return await Promise.race([p.then(()=> "resolved",()=> "rejected"),new Promise(r=>{timer=setTimeout(()=>r("pending"),100);})]);}finally{clearTimeout(timer);}}
test("pre-cancelled read never dispatches bearer",async t=>{
 let calls=0;t.mock.method(globalThis,"fetch",async()=>{calls++;return Response.json(agreement,opts);});
 const c=new AbortController();c.abort();
 assert.equal(await outcome(readAgreement(c.signal)),"rejected");assert.equal(calls,0);
});
test("cancelled allocation awaiting headers settles and discards late response",async t=>{
 const wait=deferred();let cancelled=0;
 t.mock.method(globalThis,"fetch",()=>wait.promise);
 const c=new AbortController();const pending=readAllocation(c.signal);
 await Promise.resolve();c.abort();
 const actual=await outcome(pending);
 wait.resolve(new Response(new ReadableStream({cancel(){cancelled++;}}),opts));
 await new Promise(r=>setImmediate(r));
 assert.equal(actual,"rejected");assert.equal(cancelled,1);
});
test("cancelled native byte read settles before a late bridge chunk", async t => {
  const wait = deferred(), entered = deferred();
  let cancelled = 0;
  const body = new ReadableStream({
    async pull(controller) {
      entered.resolve();
      const bytes = await wait.promise;
      // A native source may finish work after cancellation.
      try { controller.enqueue(bytes); } catch { /* closed stream */ }
    },
    cancel() { cancelled++; },
  }, { highWaterMark: 0 });
  t.mock.method(globalThis, "fetch", async () => ({ status: 200, headers: new Headers(opts.headers), body }));
  const c = new AbortController();
  const pending = readAgreement(c.signal);
  await entered.promise;
  c.abort();
  assert.equal(await outcome(pending), "rejected");
  wait.resolve(Buffer.from(JSON.stringify(agreement)));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(cancelled, 1);
  assert.equal(body.locked, false);
});
test("cancelled stream releases reader and successor remains usable",async t=>{
 let cancel=0;const entered=deferred();const stream=new ReadableStream({pull(){entered.resolve();return new Promise(()=>{});},cancel(){cancel++;}},{highWaterMark:0});
 let count=0;t.mock.method(globalThis,"fetch",async()=>++count===1?new Response(stream,opts):Response.json(allocation,opts));
 const c=new AbortController();const pending=readAgreement(c.signal);
 await entered.promise;await Promise.resolve();c.abort();
 assert.equal(await outcome(pending),"rejected");
 await new Promise(r=>setImmediate(r));
 assert.equal(stream.locked,false);assert.equal(cancel,1);
 assert.deepEqual(await readAllocation(new AbortController().signal),allocation);
});
test("late rejected bridge and cancellation listener are released",async t=>{
 const wait=deferred();
 t.mock.method(globalThis,"fetch",()=>wait.promise);
 const c=new AbortController();const pending=readAllocation(c.signal);
 await Promise.resolve();c.abort();
 assert.equal(await outcome(pending),"rejected");
 assert.equal(getEventListeners(c.signal,"abort").length,0);
 wait.reject(new Error("late synthetic rejection"));
 await new Promise(r=>setImmediate(r));
});
test("real HTTP cancellation before headers permits a fresh read",async()=>{
 const entered=deferred();let requests=0;
 const server=createServer((req,res)=>{
  requests++;
  assert.equal(req.method,"GET");
  assert.equal(req.headers.authorization,"Bearer "+token);
  if(requests===1){entered.resolve();return;}
  res.writeHead(200,opts.headers);res.end(JSON.stringify(agreement));
 });
 await new Promise((resolve,reject)=>{server.once("error",reject);server.listen(0,"127.0.0.1",resolve);});
 const url="http://127.0.0.1:"+server.address().port;
 const read=s=>readOwnedMerchantCommercialAgreementReview(url,token,"store-a",s);
 try{
  const c=new AbortController();const pending=read(c.signal);
  await entered.promise;c.abort();
  assert.equal(await outcome(pending),"rejected");
  assert.deepEqual(await read(AbortSignal.timeout(1000)),agreement);
  assert.equal(requests,2);
 }finally{server.closeAllConnections();await new Promise(r=>server.close(r));}
});
test("WLT enforces the existing twelve-second budget even when the caller never aborts", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const waiting = deferred();
  const entered = deferred();
  let fetchSignal;
  let discarded = false;
  t.mock.method(globalThis, "fetch", (_url, options) => {
    fetchSignal = options.signal;
    entered.resolve();
    return waiting.promise;
  });
  const caller = new AbortController();
  let result = "pending";
  const pending = readAgreement(caller.signal).then(() => { result = "resolved"; }, err => { result = err.status; });
  await entered.promise;
  t.mock.timers.tick(12000);
  await new Promise(r => setImmediate(r));
  const observed = result;
  const transportAborted = fetchSignal.aborted;
  caller.abort();
  waiting.resolve(new Response(new ReadableStream({cancel(){discarded=true;}}), opts));
  await pending;
  await new Promise(r => setImmediate(r));
  assert.equal(observed, 503, "uncooperative headers must settle within the existing budget");
  assert.equal(transportAborted, true);
  assert.equal(discarded, true);
  assert.equal(getEventListeners(caller.signal, "abort").length, 0);
});

test("WLT timeout also releases a stalled body without cancelling its caller", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const entered = deferred();
  let cancelled = false;
  const body = new ReadableStream({
    pull(){ entered.resolve(); return new Promise(() => {}); },
    cancel(){ cancelled = true; },
  }, {highWaterMark:0});
  t.mock.method(globalThis,"fetch",async()=>new Response(body,opts));
  const caller = new AbortController();
  let result = "pending";
  const pending = readAgreement(caller.signal).then(()=>{result="resolved";},err=>{result=err.status;});
  await entered.promise;
  t.mock.timers.tick(12000);
  await new Promise(r=>setImmediate(r));
  const observed={result,cancelled,locked:body.locked,callerAborted:caller.signal.aborted};
  caller.abort();
  await pending;
  assert.deepEqual(observed,{result:503,cancelled:true,locked:false,callerAborted:false});
});

test("WLT refuses non-owner paths and accepts the valid default loopback port", async t => {
  const {readOwner}=await import("./transport.ts");
  const signal=new AbortController().signal;
  let calls=0;
  t.mock.method(globalThis,"fetch",async()=>{calls++;return Response.json(agreement,opts);});
  for(const path of ["//elsewhere.test/a","https://elsewhere.test/a","/\\elsewhere.test/a"]) {
    await assert.rejects(()=>readOwner(origin,token,"GET",path,signal, value => value),{status:503});
  }
  assert.equal(calls,0);
  assert.deepEqual(await readOwner("http://127.0.0.1:80",token,"GET","/v1/wallets/me",signal, value => value),agreement);
  assert.equal(calls,1);
});

test("WLT cleanup failures do not replace the admitted error or hold the reader", async t => {
  for(const headers of [
    {"Content-Type":"text/html","Cache-Control":"no-store"},
    {"Content-Type":"application/json","Cache-Control":"no-store"},
  ]) {
    const body=new ReadableStream({
      pull(c){c.enqueue(new Uint8Array(4097));},
      cancel(){return Promise.reject(new Error("noncooperative cleanup"));},
    },{highWaterMark:0});
    t.mock.method(globalThis,"fetch",async()=>new Response(body,{headers}));
    await assert.rejects(()=>readAgreement(new AbortController().signal),
      {status:headers["Content-Type"]==="text/html"?503:502});
    assert.equal(body.locked,false);
    t.mock.restoreAll();
  }
});

test("WLT normalizes network failures and malformed metadata without exposing a reply", async t => {
  const signal=new AbortController().signal;
  t.mock.method(globalThis,"fetch",async()=>{throw new Error("synthetic network failure");});
  await assert.rejects(()=>readAgreement(signal),{status:503});
  for (const length of ["not-a-number","4097"]) {
    globalThis.fetch.mock.mockImplementation(async()=>new Response("{}",{headers:{...opts.headers,"Content-Length":length}}));
    await assert.rejects(()=>readAgreement(signal),{status:502});
  }
  globalThis.fetch.mock.mockImplementation(async()=>new Response("{bad",opts));
  await assert.rejects(()=>readAgreement(signal),{status:502});
  assert.equal(getEventListeners(signal,"abort").length,0);
});

test("WLT uses a single budget across headers and body and clears it on recovery", async t => {
  t.mock.timers.enable({apis:["setTimeout"]});
  const waiting=deferred(),entered=deferred(),reading=deferred();
  let cancelled=false;
  const stream=new ReadableStream({pull(){reading.resolve();return new Promise(()=>{});},
    cancel(){cancelled=true;}},{highWaterMark:0});
  t.mock.method(globalThis,"fetch",()=>{entered.resolve();return waiting.promise;});
  const caller=new AbortController();
  const pending=assert.rejects(()=>readAgreement(caller.signal),{status:503});
  await entered.promise;
  t.mock.timers.tick(11000);
  waiting.resolve(new Response(stream,opts));
  await reading.promise;
  t.mock.timers.tick(1000);
  await pending;
  assert.equal(cancelled,true);
  assert.equal(stream.locked,false);
  assert.equal(caller.signal.aborted,false);
  globalThis.fetch.mock.mockImplementation(async()=>Response.json(agreement,opts));
  assert.deepEqual(await readAgreement(caller.signal),agreement);
  t.mock.timers.tick(12000);
  assert.equal(getEventListeners(caller.signal,"abort").length,0);
});

test("WLT never dispatches an invalid credential or a synchronously abandoned read", async t => {
  const {readOwner}=await import("./transport.ts");
  let calls=0;
  t.mock.method(globalThis,"fetch",async()=>{calls++;return Response.json(agreement,opts);});
  await assert.rejects(()=>readOwner(origin,"invalid","GET","/v1/wallets/me",new AbortController().signal, value => value),{status:401});
  const caller=new AbortController();
  const pending=readAgreement(caller.signal);
  caller.abort();
  await assert.rejects(pending,{status:503});
  assert.equal(calls,0);
  assert.equal(getEventListeners(caller.signal,"abort").length,0);
});

test("WLT cannot confirm denial when the native response body is inaccessible", async t => {
  t.mock.method(globalThis,"fetch",async()=>({
    status:403, headers:new Headers(opts.headers),
    get body(){throw new Error("bridge cleanup error");},
  }));
  await assert.rejects(()=>readAgreement(new AbortController().signal),{status:502});
});

test("private WLT transport dispatches only contracted read paths and cursor operation", async t => {
  const { readOwner } = await import("./transport.ts");
  const signal = new AbortController().signal;
  const sent = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    sent.push([url.pathname, url.search, options.method]);
    return Response.json(agreement, opts);
  });
  for (const path of ["/health", "/v1/unknown", "/v1/wallets/me?actorId=other",
    "/v1/wallets/me#fragment", "/v1/wallets/../wallets/me",
    "/v1/wallets/me/order-payment-allocations/%2e%2e",
    "/v1/merchants/stores/INVALID/commercial-agreement",
    "/v1/operators/stores/store-a/commercial-agreement/"]) {
    await assert.rejects(() => readOwner(origin, token, "GET", path, signal, value => value), {status:503});
  }
  await assert.rejects(() => readOwner(origin, token, "POST", "/v1/wallets/me", signal, value => value), {status:503});
  const cursor = Buffer.from("2026-11-20T00:00:00Z|funding-page-00").toString("base64url");
  await assert.rejects(() => readOwner(origin, token, "GET", "/v1/wallets/me", signal, value => value, cursor), {status:400});
  assert.deepEqual(sent, []);
  const reads = (await financialCases()).filter(entry => !entry.command);
  for (const { path } of reads) await readOwner(origin, token, "GET", path, signal, value => value);
  const history = reads.filter(entry => entry.name === "listCurrentCustomerWalletTransactions" ||
    entry.name === "listCurrentCaptainPersonalFundingTransactions");
  assert.equal(history.length, 2);
  for (const { path } of history) await readOwner(origin, token, "GET", path, signal, value => value, cursor);
  assert.deepEqual(sent, [...reads.map(({ path }) => [path, "", "GET"]),
    ...history.map(({ path }) => [path, "?cursor=" + cursor, "GET"])]);
});

test("WLT normalizes synchronous native response accessor and reader acquisition failures", async t => {
  const signal = new AbortController().signal;
  for (const response of [
    { status: 200, headers: new Headers(opts.headers), get body() { throw new Error("bridge"); } },
    { status: 200, headers: new Headers(opts.headers), body: { getReader() { throw new Error("reader"); } } },
  ]) {
    t.mock.method(globalThis, "fetch", async () => response);
    await assert.rejects(() => readAgreement(signal), {status:502});
    t.mock.restoreAll();
  }
  let cancelled = 0;
  const body = new ReadableStream({ cancel() { cancelled++; } });
  t.mock.method(globalThis, "fetch", async () => ({
    get status() { throw new Error("bridge status"); },
    headers: new Headers(opts.headers), body,
  }));
  await assert.rejects(() => readAgreement(signal), { status: 502 });
  assert.equal(cancelled, 1);
  assert.equal(body.locked, false);
  t.mock.restoreAll();
  let statusReads = 0;
  t.mock.method(globalThis, "fetch", async () => ({
    get status() { return ++statusReads === 1 ? 401 : 200; },
    headers: new Headers({ ...opts.headers, "WWW-Authenticate": 'Bearer realm="wlt"' }),
    body: new Response('{"error":"UNAUTHORIZED"}').body,
  }));
  await assert.rejects(() => readAgreement(signal), { status: 401 });
  assert.equal(statusReads, 1);
  t.mock.restoreAll();
  t.mock.method(globalThis, "fetch", async () => Response.json(agreement, opts));
  assert.deepEqual(await readAgreement(signal), agreement);
});
test("WLT invalid origins, malformed cursor and broken header bridge never admit a read", async t => {
  const { readOwner } = await import("./transport.ts");
  const signal = new AbortController().signal;
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    return { status: 200, get headers() { throw new Error("bridge headers"); }, body: null };
  });
  for (const source of ["https://127.0.0.1:3203", "http://127.0.0.1:65536", "http://127.0.0.1:0"]) {
    await assert.rejects(() => readOwner(source, token, "GET", "/v1/wallets/me", signal, value => value), {status:503});
  }
  for (const cursor of [null, "short", "a".repeat(241)]) {
    await assert.rejects(() => readOwner(origin, token, "GET", "/v1/wallets/me/transactions", signal, value => value, cursor), {status:400});
  }
  assert.equal(calls, 0);
  await assert.rejects(() => readAgreement(signal), {status:502});
  assert.equal(calls, 1);
  globalThis.fetch.mock.mockImplementation(async () => Response.json(agreement, opts));
  assert.deepEqual(await readAgreement(signal), agreement);
});
test("WLT refuses contradictory framing and declared-length mismatch before publishing a financial reply", async t => {
  const payload = JSON.stringify(agreement);
  const exact = String(Buffer.byteLength(payload));
  const cases = [
    { "Content-Length": "0" },
    { "Content-Length": String(Number(exact) - 1) },
    { "Content-Length": String(Number(exact) + 1) },
    { "Content-Length": exact, "Transfer-Encoding": "chunked" },
    { "Transfer-Encoding": "gzip, chunked" },
    { "Content-Encoding": "gzip" },
  ];
  let next;
  t.mock.method(globalThis, "fetch", async () => next);
  for (const extra of cases) {
    next = new Response(payload, { headers: {...opts.headers, ...extra} });
    await assert.rejects(() => readAgreement(new AbortController().signal), {status:502}, JSON.stringify(extra));
    assert.equal(next.body.locked, false);
  }
  for (const extra of cases) {
    next = fragmentedReply(payload, {...opts.headers, ...extra});
    await assert.rejects(() => readAgreement(new AbortController().signal), {status:502}, JSON.stringify(extra));
  }
  for (const extra of [{"Content-Length":exact}, {"Transfer-Encoding":"chunked"}, {}]) {
    next = new Response(payload, {headers:{...opts.headers,...extra}});
    assert.deepEqual(await readAgreement(new AbortController().signal), agreement);
    next = fragmentedReply(payload, {...opts.headers,...extra});
    assert.deepEqual(await readAgreement(new AbortController().signal), agreement);
  }
});

test("WLT verifies declared UTF-8 length rather than JavaScript string length", async t => {
  const {readCurrentCustomerWallet} = await import("./wallet-read.ts");
  const reply = {actorId:"عميل-أ",currency:"YER",balanceYer:"17",availableYer:"17"};
  const payload = JSON.stringify(reply);
  let response;
  t.mock.method(globalThis,"fetch",async()=>response);
  for (const length of [payload.length, Buffer.byteLength(payload)]) {
    response = fragmentedReply(payload, {...opts.headers,"Content-Length":String(length)});
    const read = () => readCurrentCustomerWallet(origin,token,reply.actorId,new AbortController().signal);
    if (length === payload.length) await assert.rejects(read,{status:502});
    else assert.deepEqual(await read(),reply);
  }
});

test("every WLT owner read rejects ambiguous JSON documents across whole and fragmented byte streams", async t => {
  const { readOwner } = await import("./transport.ts");
  const paths = (await financialCases()).filter(entry => !entry.command).map(entry => entry.path);
  const bad = [
    '{"actorId":"wallet-other","actorId":"wallet-one"}',
    '{"actorId":"wallet-one","\\u0061ctorId":"wallet-one"}',
    '{"allocation":{"totalYer":"999","totalYer":"12"}}',
    '{"items":[{"fundingId":"one","fundingId":"two"}]}',
    '{"nested":{"a\\"b":1,"a\\u0022b":2}}',
    '{"nested":{"😀":1,"\\ud83d\\ude00":2}}',
    '{"__proto__":1,"__proto__":2}',
    '{"name":"\\ud800"}',
    '{"\\udfff":"value"}',
    '{"nested":[{"name":"\\ud83dx"}]}',
    '{"nested":{"value":1.25}}',
    '{"items":[0.125]}',
    '{"version":2.00000000000000001}',
    '{"nested":{"period":30.00000000000000001}}',
    '{"items":[{"fee":1e-9999}]}',
    '{"version":9007199254740992}',
    '{"version":1e9999}',
    '{"version":-9007199254740992}',
    '\uFEFF{"actorId":"wallet-one"}',
    '{"invalid":}',
    '[{"actorId":"wallet-one"}]',
    'null',
  ];
  const good = {
    unicode: { "😀": "صنعاء", paired: "\uD83D\uDE00", escaped: "\\ud800" },
    actorId: "wallet-one",
    items: [{ fundingId: "one" }, { fundingId: "two" }],
    nested: { 'a"b': "string with { [ \" : }", other: { 'a"b': 2 } },
  };
  let raw;
  let native = false;
  let last;
  t.mock.method(globalThis, "fetch", async () => {
    last = native
      ? fragmentedReply(raw, opts.headers)
      : new Response(raw, opts);
    return last;
  });
  const signal = new AbortController().signal;
  for (const path of paths) {
    for (const isNative of [false, true]) {
      native = isNative;
      for (raw of bad) {
        await assert.rejects(() => readOwner(origin, token, "GET", path, signal, value => value), { status: 502 }, raw);
        assert.equal(last.body.locked, false);
        assert.equal(getEventListeners(signal, "abort").length, 0);
      }
      raw = JSON.stringify(good);
      assert.deepEqual(await readOwner(origin, token, "GET", path, signal, value => value), good);
      raw = '{"version":20e-1,"fee":0e-9999,"period":30.00,"max":9007199254740991,"literal":"2.00000000000000001","amount":"9007199254740993"}';
      assert.deepEqual(await readOwner(origin, token, "GET", path, signal, value => value), {
        version: 2, fee: 0, period: 30, max: Number.MAX_SAFE_INTEGER,
        literal: "2.00000000000000001", amount: "9007199254740993",
      });
    }
  }
});

test("actual loopback WLT read rejects contradictory financial evidence and recovers", async () => {
  const { readCurrentCustomerWallet } = await import("./wallet-read.ts");
  const valid = { actorId: "wallet-one", currency: "YER", balanceYer: "12", availableYer: "12" };
  const raw = '{"actorId":"wallet-other","actorId":"wallet-one","currency":"YER","balanceYer":"999","balanceYer":"12","availableYer":"12"}';
  let requests = 0;
  const server = createServer((req, res) => {
    assert.equal(req.url, "/v1/wallets/me");
    assert.equal(req.headers.authorization, "Bearer " + token);
    const payload = ++requests === 1 ? raw : JSON.stringify(valid);
    res.writeHead(200, { ...opts.headers, "Content-Length": String(Buffer.byteLength(payload)) });
    res.end(payload);
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const url = "http://127.0.0.1:" + server.address().port;
  try {
    await assert.rejects(() => readCurrentCustomerWallet(url, token, "wallet-one", AbortSignal.timeout(2000)), { status: 502 });
    assert.deepEqual(await readCurrentCustomerWallet(url, token, "wallet-one", AbortSignal.timeout(2000)), valid);
    assert.equal(requests, 2);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});


// One native SDK case per authenticated owner operation. The generated
// contract owns the inventory and method/path, not these test descriptions.
// Each case supplies the real public SDK call and its successful fixture.
async function financialCases() {
  const sdk = await import("./index.ts");
  const { wltOperations, wltBrowserGrantRoles } = await import("./generated/wlt-operations.ts");
  const actor = "wallet-one";
  const history = { actorId: actor, currency: "YER", items: [], hasMore: false, nextCursor: null };
  const decision = { version: 1, proposalOperationId: "proposal-0001", operationId: "decision-0001", decision: "ACCEPTED", reason: "consent" };
  const proposal = { expectedVersion: 0, operationId: "proposal-0001", feeModel: "COMMISSION",
    collector: "STORE_MANAGED", commissionBasisPoints: 0, fulfillmentModes: ["CUSTOMER_PICKUP"],
    proposedEffectiveAt: "2027-01-01T00:00:00Z", reason: "proposal" };
  const decisionReceipt = { storeId: "store-a", version: 1, proposalOperationId: decision.proposalOperationId, operationId: decision.operationId, state: "RECORDED" };
  const proposalReceipt = { storeId: "store-a", version: 1, operationId: proposal.operationId, state: "RECORDED" };
  const fixtures = {
    getCurrentCaptainCodCoverage: [
      (base, bearer, signal) => sdk.readCurrentCaptainCodCoverage(base, bearer, actor, signal),
      { actorId: actor, currency: "YER", postedPersonalFundingYer: "12", activeCodHoldYer: "3", debitedCodYer: "2", availableCodCoverYer: "7" },
    ],
    getCurrentCaptainCodHold: [
      (base, bearer, signal) => sdk.readCurrentCaptainCodHold(base, bearer, actor, "assign-0001", signal),
      { actorId: actor, assignmentId: "assign-0001", hold: { orderId: "order-0001", storeId: "store-a", relationshipRevision: 3, orderTotalYer: "12", cashYer: "3", currency: "YER", state: "HELD" } },
    ],
    getCurrentCaptainPersonalFundingBalance: [
      (base, bearer, signal) => sdk.readCurrentCaptainPersonalFunding(base, bearer, actor, signal),
      { actorId: actor, currency: "YER", postedPersonalFundingYer: "12" },
    ],
    getCurrentCaptainSettlementDestination: [
      (base, bearer, signal) => sdk.readCurrentCaptainSettlementDestination(base, bearer, actor, signal),
      { actorId: actor, beneficiaryRole: "captain", destination: null },
    ],
    getCurrentCaptainSettlementIntake: [
      (base, bearer, signal) => sdk.readCurrentCaptainSettlementIntake(base, bearer, actor, signal),
      { actorId: actor, intake: null },
    ],
    getCurrentCustomerOrderPaymentAllocation: [
      (base, bearer, signal) => sdk.readCurrentCustomerOrderPaymentAllocation(base, bearer, actor, "checkout-0001", signal), allocation,
    ],
    getCurrentCustomerWalletBalance: [
      (base, bearer, signal) => sdk.readCurrentCustomerWallet(base, bearer, actor, signal),
      { actorId: actor, currency: "YER", balanceYer: "12", availableYer: "12" },
    ],
    getOperatorBeneficiaryDestination: [
      (base, bearer, signal) => sdk.readOperatorBeneficiaryDestination(base, bearer, "captain", actor, signal),
      { actorId: actor, beneficiaryRole: "captain", destination: null },
    ],
    getOperatorCommercialAgreementReview: [
      (base, bearer, signal) => sdk.readOperatorCommercialAgreementReview(base, bearer, "store-a", signal), agreement,
    ],
    getOperatorCustomerManualWithdrawal: [
      (base, bearer, signal) => sdk.readOperatorCustomerManualWithdrawal(base, bearer, "wd-00000001", signal),
      { withdrawalId: "wd-00000001", withdrawal: null },
    ],
    getOperatorStoreCommissionReceivables: [
      (base, bearer, signal) => sdk.readOperatorStoreCommissionReceivables(base, bearer, "store-a", signal),
      { storeId: "store-a", currency: "YER", totalAccruedYer: "5000", totalClearedYer: "2000", outstandingYer: "3000", receivableCount: 2, remittanceCount: 1 },
    ],
    getOwnedMerchantCommercialAgreementReview: [
      (base, bearer, signal) => sdk.readOwnedMerchantCommercialAgreementReview(base, bearer, "store-a", signal), agreement,
    ],
    getOwnedMerchantStoreCommissionReceivables: [
      (base, bearer, signal) => sdk.readOwnedMerchantStoreCommissionReceivables(base, bearer, "store-a", signal),
      { storeId: "store-a", currency: "YER", totalAccruedYer: "5000", totalClearedYer: "2000", outstandingYer: "3000", receivableCount: 2, remittanceCount: 1 },
    ],
    listCurrentCaptainPersonalFundingTransactions: [
      (base, bearer, signal) => sdk.readCurrentCaptainPersonalFundingTransactions(base, bearer, actor, signal), history,
    ],
    listCurrentCustomerWalletTransactions: [
      (base, bearer, signal) => sdk.readCurrentCustomerWalletTransactions(base, bearer, actor, signal), history,
    ],
    listOperatorOrderRefundCompensations: [
      (base, bearer, signal) => sdk.listOperatorOrderRefundCompensations(base, bearer, "order-0001", signal),
      { orderId: "order-0001", items: [] },
    ],
    recordCurrentCaptainSettlementIntake: [
      (base, bearer, signal) => sdk.recordCurrentCaptainSettlementIntake(base, bearer, actor, { operationId: "intake-0001", requestedAmountYer: "5000" }, signal),
      { actorId: actor, intakeId: "intake-0001", operationId: "intake-0001", requestedAmountYer: "5000", currency: "YER", state: "RECORDED" },
    ],
    recordIsolatedFinanceAgreementDecision: [
      (base, bearer, signal) => sdk.recordIsolatedFinanceAgreementDecision(base, bearer, "store-a", { ...decision, decision: "FINANCE_APPROVED" }, signal), decisionReceipt,
    ],
    recordIsolatedFinanceAgreementProposal: [
      (base, bearer, signal) => sdk.recordIsolatedFinanceAgreementProposal(base, bearer, "store-a", proposal, signal), proposalReceipt,
    ],
    recordIsolatedMerchantAgreementDecision: [
      (base, bearer, signal) => sdk.recordIsolatedMerchantAgreementDecision(base, bearer, "store-a", decision, signal), decisionReceipt,
    ],
    recordOperatorBeneficiaryDestination: [
      (base, bearer, signal) => sdk.recordOperatorBeneficiaryDestination(base, bearer, "captain", actor, { operationId: "dest-0001", providerId: "jawali", identifierType: "PHONE", receivingIdentifier: "777123456", officialName: "أحمد علي", status: "VERIFIED", reason: "verified" }, signal),
      { actorId: actor, beneficiaryRole: "captain", destinationId: "dest-0001", operationId: "dest-0001", status: "VERIFIED", state: "RECORDED" },
    ],
    recordOperatorCustomerManualWithdrawalEvent: [
      (base, bearer, signal) => sdk.recordOperatorCustomerManualWithdrawalEvent(base, bearer, "wd-00000001", { operationId: "op-wd-00001", stage: "REQUESTED", customerActorId: actor, amountYer: "1500", statementReference: null, reason: "customer request" }, signal),
      { withdrawalId: "wd-00000001", stage: "REQUESTED", operationId: "op-wd-00001", customerActorId: actor, amountYer: "1500", currency: "YER", state: "RECORDED" },
    ],
    recordOperatorOrderRefundCompensation: [
      (base, bearer, signal) => sdk.recordOperatorOrderRefundCompensation(base, bearer, "order-0001", { adjustmentId: "adj-00000001", orderLineId: "line-0001", customerActorId: actor, originalLineAmountYer: "1000", compensatedAmountYer: "800", reason: "removed item" }, signal),
      { adjustmentId: "adj-00000001", orderId: "order-0001", orderLineId: "line-0001", customerActorId: actor, compensatedAmountYer: "800", currency: "YER", state: "RECORDED" },
    ],
    recordOperatorStoreCommissionRemittance: [
      (base, bearer, signal) => sdk.recordOperatorStoreCommissionRemittance(base, bearer, "store-a", { operationId: "remit-0001", clearanceKind: "VERIFIED_REMITTANCE", amountYer: "2000", evidenceReference: "REF-0001", reason: "settled" }, signal),
      { storeId: "store-a", operationId: "remit-0001", clearanceKind: "VERIFIED_REMITTANCE", amountYer: "2000", currency: "YER", evidenceReference: "REF-0001", state: "RECORDED" },
    ],
  };
  const expected = Object.keys(wltOperations).filter(name => name !== "getWltDevelopmentHealth").sort();
  assert.deepEqual(Object.keys(wltBrowserGrantRoles).sort(), expected);
  assert.deepEqual(Object.keys(fixtures).sort(), expected, "every authenticated WLT operation needs a native SDK case");
  return Object.entries(fixtures).map(([name, [invoke, reply]]) => {
    const operation = wltOperations[name];
    assert.ok(operation.method === "GET" || operation.method === "POST");
    const path = operation.path.replace("{storeID}", "store-a")
      .replace("{checkoutID}", "checkout-0001").replace("{assignmentID}", "assign-0001")
      .replace("{beneficiaryRole}", "captain").replace("{actorId}", actor)
      .replace("{withdrawalId}", "wd-00000001").replace("{orderId}", "order-0001");
    assert.ok(!path.includes("{"), name);
    return { name, invoke, reply, path, method: operation.method, command: operation.method === "POST" };
  });
}

test("all WLT reads require primitive connection fields without coercion or dispatch", async t => {
  const { readOwner, requestIsolatedAgreementCommand } = await import("./transport.ts");
  const signal = AbortSignal.timeout(2000);
  let coercions = 0;
  const object = { toString() { coercions++; return origin; } };
  const credential = { toString() { coercions++; return token; } };
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(agreement, opts));
  const reads = (await financialCases()).filter(entry => !entry.command);
  for (const { invoke } of reads) {
    const read = (base, bearer) => invoke(base, bearer, signal);
    for (const invalid of [null, [], [origin], new String(origin), object, "http://127.0.0.1:3203\n"]) {
      await assert.rejects(() => read(invalid, token), { status: 503 });
    }
    for (const invalid of [null, [], [token], new String(token), credential, token + "\n", token + "=", token.slice(0, -1) + "B", 5]) {
      await assert.rejects(() => read(origin, invalid), { status: 401 });
    }
  }
  for (const path of [null, ["/v1/wallets/me"], new String("/v1/wallets/me")]) {
    await assert.rejects(() => readOwner(origin, token, "GET", path, signal, value => value), { status: 503 });
  }
  const { wltOperations } = await import("./generated/wlt-operations.ts");
  const command = wltOperations.recordIsolatedFinanceAgreementProposal.path;
  const target = command.replace("{storeID}", "store-a");
  await assert.rejects(() => readOwner(origin, token, "POST", target, signal, value => value), { status: 503 });
  await assert.rejects(() => requestIsolatedAgreementCommand(object, token, target, "{}", signal, (status, value) => ({ status, value })), { status: 503 });
  await assert.rejects(() => requestIsolatedAgreementCommand(origin, credential, target, "{}", signal, (status, value) => ({ status, value })), { status: 401 });
  await assert.rejects(() => requestIsolatedAgreementCommand(origin, token, target, [], signal, (status, value) => ({ status, value })), { status: 400 });
  assert.equal(coercions, 0);
  assert.equal(fetch.mock.callCount(), 0);
});

test("all authenticated WLT operations require the owner's authentication challenge", async () => {
  const operations = await financialCases();
  let active, challenge;
  let requests = 0;
  const server = createServer((req, res) => {
    requests++;
    assert.equal(req.method, active.method);
    assert.equal(req.url, active.path);
    assert.equal(req.headers.authorization, "Bearer " + token);
    req.resume();
    const headers = { ...opts.headers };
    if (challenge !== undefined) headers["WWW-Authenticate"] = challenge;
    res.writeHead(401, headers);
    res.end('{"error":"UNAUTHORIZED"}');
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const url = "http://127.0.0.1:" + server.address().port;
  const signal = () => AbortSignal.timeout(2000);
  const canonical = 'Bearer realm="wlt"';
  const failures = [];
  try {
    for (active of operations) {
      const { invoke, command, name } = active;
      for (const value of [canonical, undefined, 'Bearer realm="identity"', 'Basic realm="wlt"', [canonical, canonical]]) {
        challenge = value;
        const before = requests;
        const valid = value === canonical;
        const expected = command ? { status: valid ? 401 : 503, outcome: valid ? "REJECTED" : "UNCONFIRMED" } : { status: valid ? 401 : 502 };
        try {
          await assert.rejects(() => invoke(url, token, signal()), expected);
          assert.equal(requests, before + 1);
        } catch (error) {
          failures.push({ operation: name, challenge: value, expected, actual: error.actual ?? error.message });
        }
      }
    }
    assert.deepEqual(failures, []);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test("all authenticated WLT reads require exact admitted rejection evidence", async () => {
  const reads = (await financialCases()).filter(entry => !entry.command);
  let active, current;
  let requests = 0;
  const server = createServer((req, res) => {
    requests++;
    assert.equal(req.method, active.method);
    assert.equal(req.url, active.path);
    assert.equal(req.headers.authorization, "Bearer " + token);
    res.writeHead(current.status, current.headers ?? {
      ...opts.headers,
      ...(current.status === 401 ? { "WWW-Authenticate": 'Bearer realm="wlt"' } : {}),
    });
    res.end(current.body);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const url = "http://127.0.0.1:" + server.address().port;
  const signal = () => AbortSignal.timeout(2000);
  const variants = [
    { status: 400, body: '{"error":"INVALID_REQUEST"}', expected: 400 },
    { status: 401, body: '{"error":"UNAUTHORIZED"}', expected: 401 },
    { status: 403, body: '{"error":"FORBIDDEN"}', expected: 403 },
    { status: 503, body: '{"error":"OWNER_UNAVAILABLE"}', expected: 503 },
    { status: 401, body: '{"error":"FORBIDDEN"}', expected: 502 },
    { status: 403, body: '{"error":"UNRELATED_FIXTURE"}', expected: 502 },
    { status: 400, body: '{"error":"INVALID_REQUEST","extra":true}', expected: 502 },
    { status: 401, body: '{"error":"UNAUTHORIZED","error":"UNAUTHORIZED"}', expected: 502 },
    { status: 403, body: '{"code":"FORBIDDEN"}', expected: 502 },
    { status: 401, body: 'null', expected: 502 },
    { status: 401, body: '<html>gateway</html>', headers: {"Content-Type":"text/html","Cache-Control":"public"}, expected: 503 },
    { status: 403, body: '{"error":"FORBIDDEN"}', headers: {"Content-Type":"application/json","Cache-Control":"public"}, expected: 503 },
    { status: 409, body: '{"error":"FORBIDDEN"}', expected: 503 },
  ];
  try {
    for (active of reads) {
      for (const variant of variants) {
        current = variant;
        const before = requests;
        await assert.rejects(() => active.invoke(url, token, signal()), { status: variant.expected });
        assert.equal(requests, before + 1);
      }
    }
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test("all authenticated WLT operations release nonactionable incomplete HTTP replies and recover", async () => {
  const cases = await financialCases();
  let active, status, socketClosed, requests = 0;
  const server = createServer((req, res) => {
    requests++;
    assert.equal(req.method, active.method);
    assert.equal(req.url, active.path);
    assert.equal(req.headers.authorization, "Bearer " + token);
    req.resume();
    res.writeHead(status, opts.headers);
    if (status === 200) {
      res.end(JSON.stringify(active.reply));
      return;
    }
    req.socket.once("close", socketClosed.resolve);
    res.flushHeaders();
    res.write("{"); // intentionally never finish: these statuses cannot settle owner evidence
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const url = "http://127.0.0.1:" + server.address().port;
  try {
    for (active of cases) {
      for (status of [418, 503]) {
        socketClosed = deferred();
        const before = requests;
        const signal = AbortSignal.timeout(2000);
        const expected = active.command ? { status: 503, outcome: "UNCONFIRMED" } : { status: 503 };
        await assert.rejects(() => active.invoke(url, token, signal), expected);
        assert.equal(signal.aborted, false, active.name + " waited for an irrelevant body");
        let timer;
        try {
          await Promise.race([socketClosed.promise, new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(active.name + " left the response socket open")), 2000);
          })]);
        } finally { clearTimeout(timer); }
        assert.equal(requests, before + 1, active.name + " must not retry");
      }
      status = 200;
      const before = requests;
      assert.deepEqual(await active.invoke(url, token, AbortSignal.timeout(2000)), active.reply);
      assert.equal(requests, before + 1);
    }
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test("financial owner admission requires original bytes and unambiguous UTF-8 media", async t => {
  const payload = JSON.stringify(agreement);
  const signal = AbortSignal.timeout(2000);
  let next;
  let textReads = 0;
  t.mock.method(globalThis, "fetch", async () => next);
  next = {
    status: 200, headers: new Headers(opts.headers), body: null,
    text: async () => { textReads++; return payload; },
  };
  await assert.rejects(() => readAgreement(signal), { status: 502 });
  assert.equal(textReads, 0);
  for (const type of ["application/json; charset=latin1", "application/json; charset=utf-8; charset=utf-8", "application/json; unknown=value"]) {
    next = new Response(payload, { headers: { ...opts.headers, "Content-Type": type } });
    await assert.rejects(() => readAgreement(signal), { status: 502 });
    assert.equal(next.body.locked, false);
  }
  const headerValues = new Headers(opts.headers);
  let mediaReads = 0;
  next = {
    status: 200, body: new Response(payload).body,
    headers: { get(name) {
      if (name.toLowerCase() === "content-type") {
        return ++mediaReads === 1 ? "application/json; charset=latin1" : "application/json";
      }
      return headerValues.get(name);
    }},
  };
  await assert.rejects(() => readAgreement(signal), { status: 502 });
  assert.equal(next.body.locked, false);
  for (const type of ["application/json", "application/json; charset=UTF-8", 'application/json; charset="utf-8"']) {
    next = new Response(payload, { headers: { ...opts.headers, "Content-Type": type } });
    assert.deepEqual(await readAgreement(signal), agreement);
  }
});

test("financial owner byte admission rejects invalid UTF-8 without normalizing it", async t => {
  const {readCurrentCustomerWallet} = await import("./wallet-read.ts");
  const valid = { actorId: "wallet-one", currency: "YER", balanceYer: "12", availableYer: "12" };
  const prefix = Buffer.from('{"actorId":"wallet-');
  const suffix = Buffer.from('","currency":"YER","balanceYer":"12","availableYer":"12"}');
  let response;
  t.mock.method(globalThis, "fetch", async () => response);
  for (const bytes of [[0xff], [0xc0,0xaf], [0xed,0xa0,0x80], [0xe2,0x82]]) {
    response = new Response(Buffer.concat([prefix,Buffer.from(bytes),suffix]),opts);
    await assert.rejects(() => readCurrentCustomerWallet(origin,token,"wallet-one",AbortSignal.timeout(2000)), {status:502});
    assert.equal(response.body.locked,false);
  }
  response = Response.json(valid,opts);
  assert.deepEqual(await readCurrentCustomerWallet(origin,token,"wallet-one",AbortSignal.timeout(2000)),valid);
});

test("WLT reader finalization cannot replace established success, denial or cancellation", async t => {
  const caller = new AbortController();
  const cases = [
    { status: 200, text: JSON.stringify(agreement), expected: agreement },
    { status: 401, text: JSON.stringify({error:"UNAUTHORIZED"}), error: 401 },
    { status: 200, text: "{bad", error: 502 },
    { status: 200, text: "x".repeat(4097), error: 502, cancel: 1 },
    { status: 200, text: "x".repeat(4097), error: 502, cancel: 1, cancelThrows: true },
  ];
  for (const item of cases) {
    const body = new Response(item.text, opts).body;
    const reader = body.getReader();
    let cancels = 0, releases = 0;
    t.mock.method(globalThis, "fetch", async () => ({status:item.status, headers:new Headers({
      ...opts.headers, ...(item.status === 401 ? { "WWW-Authenticate": 'Bearer realm="wlt"' } : {}),
    }), body:{
      getReader:()=>({read:()=>reader.read(),cancel(){cancels++;if(item.cancelThrows)throw new Error("synthetic synchronous cancellation failure");return reader.cancel();},
        releaseLock(){releases++;reader.releaseLock();throw new Error("synthetic adapter release failure");}}),
    }}));
    if (item.error) await assert.rejects(()=>readAgreement(caller.signal),{status:item.error});
    else assert.deepEqual(await readAgreement(caller.signal),item.expected);
    assert.equal(cancels,item.cancel??0);
    assert.equal(releases,1);
    assert.equal(body.locked,false);
    assert.equal(getEventListeners(caller.signal,"abort").length,0);
    t.mock.restoreAll();
  }
  const entered=deferred(), stalled=deferred();
  let cancels=0,releases=0;
  t.mock.method(globalThis,"fetch",async()=>({status:200,headers:new Headers(opts.headers),body:{
    getReader:()=>({read(){entered.resolve();return stalled.promise;},cancel(){cancels++;return Promise.reject(new Error("cancel failure"));},
      releaseLock(){releases++;throw new Error("release failure");}}),
  }}));
  const aborting=new AbortController();
  const pending=assert.rejects(()=>readAgreement(aborting.signal),{status:503});
  await entered.promise;
  aborting.abort();
  await pending;
  stalled.resolve({done:true});
  assert.equal(cancels,1);
  assert.equal(releases,1);
  assert.equal(getEventListeners(aborting.signal,"abort").length,0);
  t.mock.restoreAll();
  t.mock.method(globalThis,"fetch",async()=>Response.json(agreement,opts));
  assert.deepEqual(await readAgreement(caller.signal),agreement);
});


test("WLT preserves the original result and releases the reader for non-Promise cleanup adapters", async t => {
  for (const cleanup of [undefined, null, {}]) {
    let cancels = 0, releases = 0;
    t.mock.method(globalThis, "fetch", async () => ({
      status: 200, headers: new Headers(opts.headers), body: {
        getReader: () => ({
          async read() { return { done: false, value: new Uint8Array(4097) }; },
          cancel() { cancels++; return cleanup; },
          releaseLock() { releases++; },
        }),
      },
    }));
    const caller = new AbortController();
    await assert.rejects(() => readAgreement(caller.signal), { status: 502 });
    assert.equal(cancels, 1);
    assert.equal(releases, 1);
    assert.equal(getEventListeners(caller.signal, "abort").length, 0);
    t.mock.restoreAll();
  }
  t.mock.method(globalThis, "fetch", async () => Response.json(agreement, opts));
  assert.deepEqual(await readAgreement(new AbortController().signal), agreement);
});

test("WLT refuses replies after the elapsed deadline even before the timer callback", async t => {
  for (const phase of ["headers", "metadata", "acquire", "chunk", "end", "decode"]) {
    await t.test(phase, async t => {
      let elapsed = 0, released = 0, cancelled = 0, reads = 0;
      const caller = new AbortController();
      t.mock.method(performance, "now", () => elapsed);
      const bytes = Buffer.from(JSON.stringify(agreement));
      const body = {
        locked: false,
        async cancel() { cancelled++; },
        getReader() {
          if (phase === "acquire") elapsed = 12000;
          return {
            async read() {
              reads++;
              if (phase === "chunk" || phase === "end" && reads === 2) elapsed = 12000;
              return reads === 1 ? {done:false,value:bytes} : {done:true};
            },
            async cancel() { cancelled++; },
            releaseLock() { released++; },
          };
        },
      };
      if (phase === "decode") {
        const decode = TextDecoder.prototype.decode;
        t.mock.method(TextDecoder.prototype, "decode", function(...args) {
          elapsed = 12000;
          return decode.apply(this,args);
        });
      }
      t.mock.method(globalThis, "fetch", async () => {
        if (phase === "headers") elapsed = 12000;
        return {status:200, get headers() {
          if (phase === "metadata") elapsed = 12000;
          return new Headers(opts.headers);
        }, body};
      });
      await assert.rejects(() => readAgreement(caller.signal), {status:503});
      assert.equal(caller.signal.aborted,false);
      assert.equal(getEventListeners(caller.signal,"abort").length,0);
      assert.equal(released, ["headers","metadata"].includes(phase) ? 0 : 1);
      assert.equal(cancelled, ["end","decode"].includes(phase) ? 0 : 1);
      if (phase === "acquire") assert.equal(reads,0);
      elapsed = 0;
      t.mock.restoreAll();
      t.mock.method(globalThis,"fetch",async()=>Response.json(agreement,opts));
      assert.deepEqual(await readAgreement(caller.signal),agreement);
    });
  }
});
test("Captain funding read binds exact actor and excludes spendability", async t => {
  const { readCurrentCaptainPersonalFunding } = await import("./index.ts");
  const valid = { actorId: "wallet-one", currency: "YER", postedPersonalFundingYer: "9223372036854775808" };
  let reply = valid;
  const fetch = t.mock.method(globalThis, "fetch", async (url) => {
    assert.equal(String(url), origin + "/v1/captains/me/personal-funding");
    return Response.json(reply, opts);
  });
  const read = (actor = "wallet-one") => readCurrentCaptainPersonalFunding(origin, token, actor, AbortSignal.timeout(2000));
  assert.deepEqual(await read(), valid);
  for (const bad of [{...valid, actorId:"wallet-two"}, {...valid, postedPersonalFundingYer: 1}, {...valid, postedPersonalFundingYer:"-1"}, {...valid, availableYer:"1"}, {...valid, currency:"USD"}]) {
    reply = bad;
    await assert.rejects(read, {status:502});
  }
  const calls = fetch.mock.callCount();
  await assert.rejects(() => read(""), {status:400});
  assert.equal(fetch.mock.callCount(), calls);
});

test("WLT never admits a response or a dispatch callback after monotonic regression", async t => {
  const { readOwner, readBrowserOwner } = await import("./transport.ts");
  let now = 100;
  let ownerSignal;
  let cancelled = 0;
  let calls = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    calls++;
    ownerSignal = init.signal;
    now = 90;
    return new Response(new ReadableStream({ cancel() { cancelled++; } }), opts);
  });
  const caller = new AbortController();
  await assert.rejects(readOwner(origin, token, "GET", "/v1/wallets/me", caller.signal, value => value), { status: 503 });
  assert.equal(ownerSignal.aborted, true);
  assert.equal(caller.signal.aborted, false);
  assert.equal(cancelled, 1);
  now = 100;
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://customer.bthwani.localhost:8081" } });
  t.after(() => previous ? Object.defineProperty(globalThis, "location", previous) : Reflect.deleteProperty(globalThis, "location"));
  const grant = Buffer.alloc(68, 7).toString("base64url");
  await assert.rejects(readBrowserOwner("http://wlt.bthwani.localhost:3213", grant, "customer", "/v1/wallets/me", caller.signal, value => value,
    undefined, () => { now = 90; }), { status: 503 });
  assert.equal(calls, 1);
});

test("all WLT native operations settle domain evidence within the original exchange lifetime", async t => {
  const cases = await financialCases();
  const actor = "wallet-one";
  for (const { name, invoke: call, reply, command } of cases) {
    const invoke = signal => call(origin, token, signal);
    await t.test(name, async t => {
      let elapsed = 0, phase = "current", settlements = 0, requests = 0;
      let caller = new AbortController();
      const freeze = Object.freeze;
      t.mock.method(performance,"now",()=>elapsed);
      t.mock.method(Object,"freeze", value => {
        if (value && typeof value === "object" &&
            (value.actorId === actor || value.withdrawalId === "wd-00000001" || (value.orderId === "order-0001" && (Object.hasOwn(value, "items") || Object.hasOwn(value, "adjustmentId"))) || value.storeId === "store-a" && (Object.hasOwn(value,"proposal") || Object.hasOwn(value,"totalAccruedYer") || Object.hasOwn(value,"operationId") && Object.hasOwn(value,"state")))) {
          settlements++;
          if (phase === "deadline") elapsed = 12000;
          if (phase === "cancel") caller.abort();
        }
        return freeze(value);
      });
      t.mock.method(globalThis,"fetch",async()=>{requests++;return Response.json(reply,opts);});
      assert.deepEqual(await invoke(caller.signal),reply);
      assert.equal(settlements,1);
      for (phase of ["deadline","cancel"]) {
        elapsed = 0;
        caller = new AbortController();
        await assert.rejects(()=>invoke(caller.signal),command ? {status:503,outcome:"UNCONFIRMED"} : {status:503});
        assert.equal(getEventListeners(caller.signal,"abort").length,0);
      }
      assert.equal(settlements,3);
      assert.equal(requests,3);

      // Rejection evidence is private too: a definitive rejection cannot
      // escape after the original lifetime has been withdrawn.
      const descriptors = Object.getOwnPropertyDescriptors;
      let denials = 0;
      t.mock.method(Object, "getOwnPropertyDescriptors", value => {
        const fields = descriptors(value);
        if (fields.error?.value === "UNAUTHORIZED") {
          denials++;
          if (phase === "deadline") elapsed = 12000;
          if (phase === "cancel") caller.abort();
        }
        return fields;
      });
      globalThis.fetch.mock.mockImplementation(async () => {
        requests++;
        return Response.json({error:"UNAUTHORIZED"}, {status:401,headers:{...opts.headers,"WWW-Authenticate":'Bearer realm="wlt"'}});
      });
      phase = "current";
      elapsed = 0;
      caller = new AbortController();
      await assert.rejects(()=>invoke(caller.signal), command ? {status:401,outcome:"REJECTED"} : {status:401});
      for (phase of ["deadline","cancel"]) {
        elapsed = 0;
        caller = new AbortController();
        await assert.rejects(()=>invoke(caller.signal),command ? {status:503,outcome:"UNCONFIRMED"} : {status:503});
        assert.equal(getEventListeners(caller.signal,"abort").length,0);
      }
      assert.equal(denials,3);
      assert.equal(requests,6);
    });
  }
});
