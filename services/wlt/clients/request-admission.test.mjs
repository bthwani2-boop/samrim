import assert from "node:assert/strict";
import { test } from "node:test";
import { wltOperations } from "./generated/wlt-operations.ts";
import { admitRequest, financialRoleAdmitted, resolveWltBrowserOrigin } from "./request-admission.ts";

const native = Buffer.alloc(32, 8).toString("base64url");
const grant = Buffer.alloc(68, 7).toString("base64url");
const host = "http://127.0.0.1:3213";
const emulator = "http://10.0.2.2:3213";
const browser = "http://wlt.bthwani.localhost:3213";
const cursor = Buffer.from("2026-11-20T00:00:00Z|funding-page-00").toString("base64url");
const roles = ["customer", "captain", "merchant", "operator"];
const cases = [
  ["getCurrentCustomerWalletBalance", "customer", "GET", "/v1/wallets/me", false],
  ["listCurrentCustomerWalletTransactions", "customer", "GET", "/v1/wallets/me/transactions", true],
  ["getCurrentCustomerOrderPaymentAllocation", "customer", "GET", "/v1/wallets/me/order-payment-allocations/checkout-0001", false],
  ["getCurrentCaptainPersonalFundingBalance", "captain", "GET", "/v1/captains/me/personal-funding", false],
  ["listCurrentCaptainPersonalFundingTransactions", "captain", "GET", "/v1/captains/me/personal-funding/transactions", true],
  ["getCurrentCaptainCodCoverage", "captain", "GET", "/v1/captains/me/cod-coverage", false],
  ["getCurrentCaptainCodHold", "captain", "GET", "/v1/captains/me/cod-holds/assign-0001", false],
  ["getCurrentCaptainSettlementDestination", "captain", "GET", "/v1/captains/me/settlement-destination", false],
  ["getCurrentCaptainSettlementIntake", "captain", "GET", "/v1/captains/me/settlement-intake", false],
  ["recordCurrentCaptainSettlementIntake", "captain", "POST", "/v1/captains/me/settlement-intake", false],
  ["getOwnedMerchantCommercialAgreementReview", "merchant", "GET", "/v1/merchants/stores/store-a/commercial-agreement", false],
  ["getOwnedMerchantStoreCommissionReceivables", "merchant", "GET", "/v1/merchants/stores/store-a/commission-receivables", false],
  ["getOperatorCommercialAgreementReview", "operator", "GET", "/v1/operators/stores/store-a/commercial-agreement", false],
  ["getOperatorStoreCommissionReceivables", "operator", "GET", "/v1/operators/stores/store-a/commission-receivables", false],
  ["recordOperatorStoreCommissionRemittance", "operator", "POST", "/v1/operators/stores/store-a/commission-receivables/remittances", false],
  ["getOperatorBeneficiaryDestination", "operator", "GET", "/v1/operators/beneficiaries/captain/wallet-one/destination", false],
  ["recordOperatorBeneficiaryDestination", "operator", "POST", "/v1/operators/beneficiaries/captain/wallet-one/destination", false],
  ["getOperatorCustomerManualWithdrawal", "operator", "GET", "/v1/operators/withdrawals/wd-00000001", false],
  ["recordOperatorCustomerManualWithdrawalEvent", "operator", "POST", "/v1/operators/withdrawals/wd-00000001/events", false],
  ["listOperatorOrderRefundCompensations", "operator", "GET", "/v1/operators/orders/order-0001/refund-compensations", false],
  ["recordOperatorOrderRefundCompensation", "operator", "POST", "/v1/operators/orders/order-0001/refund-compensations", false],
  ["recordIsolatedMerchantAgreementDecision", "merchant", "POST", "/v1/merchants/stores/store-a/commercial-agreement/decisions", false],
  ["recordIsolatedFinanceAgreementProposal", "operator", "POST", "/v1/operators/stores/store-a/commercial-agreement/proposals", false],
  ["recordIsolatedFinanceAgreementDecision", "operator", "POST", "/v1/operators/stores/store-a/commercial-agreement/decisions", false],
];

test("every contracted WLT operation uses one native and role-bound browser admission", t => {
  assert.deepEqual(cases.map(([name]) => name).sort(),
    Object.keys(wltOperations).filter(name => name !== "getWltDevelopmentHealth").sort());
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  t.after(() => previous ? Object.defineProperty(globalThis, "location", previous) : Reflect.deleteProperty(globalThis, "location"));
  for (const [name, ownerRole, method, path, history] of cases) {
    const body = method === "POST" ? "{}" : undefined;
    const otherMethod = method === "GET" ? "POST" : "GET";
    const check = (request, origin, credential, query = "") => {
      assert.equal(request.url.href, origin + path + query, name);
      assert.equal(request.token, credential, name);
      assert.equal(request.maxBytes, history ? 8192 : 4096, name);
    };
    const otherMethodContracted = cases.some(([, , m, p]) => m === otherMethod && p === path);
    check(admitRequest(host, native, method, path, undefined, body), host, native);
    if (!otherMethodContracted) {
      assert.throws(() => admitRequest(host, native, otherMethod, path, undefined, "{}"), { status: 503 });
    }
    if (method === "POST") {
      assert.throws(() => admitRequest(host, native, method, path, undefined, ""), { status: 400 });
    }
    if (method === "POST" && ownerRole === "operator") {
      assert.throws(() => admitRequest(emulator, native, method, path, undefined, body), { status: 503 });
    } else check(admitRequest(emulator, native, method, path, undefined, body), emulator, native);
    if (history) check(admitRequest(host, native, method, path, cursor), host, native, "?cursor=" + cursor);
    else assert.throws(() => admitRequest(host, native, method, path, cursor, body), { status: 400 });
    for (const role of roles) {
      Object.defineProperty(globalThis, "location", {
        configurable: true,
        value: { origin: role === "operator" ? "http://localhost:13000" : "http://" + role + ".bthwani.localhost:8081" },
      });
      assert.equal(financialRoleAdmitted(name, role), role === ownerRole);
      if (role !== ownerRole) {
        assert.throws(() => admitRequest(browser, grant, method, path, undefined, body, role), { status: 403 });
      } else {
        check(admitRequest(browser, grant, method, path, undefined, body, role), browser, grant);
        assert.throws(() => admitRequest(browser, native, method, path, undefined, body, role), { status: 401 });
        if (!otherMethodContracted) {
          assert.throws(() => admitRequest(browser, grant, otherMethod, path, undefined, "{}", role), { status: 403 });
        }
        if (history) check(admitRequest(browser, grant, method, path, cursor, body, role), browser, grant, "?cursor=" + cursor);
        else assert.throws(() => admitRequest(browser, grant, method, path, cursor, body, role), { status: 400 });
      }
    }
    for (const suffix of ["/", "?unexpected=1", "#fragment", "\n"]) {
      assert.throws(() => admitRequest(host, native, method, path + suffix, undefined, body), { status: 503 });
    }
  }
  assert.equal(financialRoleAdmitted("getWltDevelopmentHealth", "operator"), false);
  assert.equal(financialRoleAdmitted("constructor", "operator"), false);
  assert.throws(() => admitRequest(host, native, "GET", "/health"), { status: 503 });
});

test("financial history admission rejects semantic cursor aliases before transport", t => {
  const previous=Object.getOwnPropertyDescriptor(globalThis,"location");
  t.after(()=>previous?Object.defineProperty(globalThis,"location",previous):Reflect.deleteProperty(globalThis,"location"));
  const malformed=["a".repeat(24),cursor+"\n",Buffer.from("2026-02-30T00:00:00Z|funding-001").toString("base64url"),Buffer.from("2026-11-20T00:00:00.100Z|funding-001").toString("base64url")];
  for (const [name,role,method,path] of cases.filter(row=>row[4])) {
    Object.defineProperty(globalThis,"location",{configurable:true,value:{origin:"http://"+role+".bthwani.localhost:8081"}});
    for(const invalid of malformed){
      assert.throws(()=>admitRequest(host,native,method,path,invalid),{status:400},name);
      assert.throws(()=>admitRequest(browser,grant,method,path,invalid,undefined,role),{status:400},name);
    }
  }
});

test("WLT uses the same exact Identity grant wire format without coercion",t=>{
  const previous=Object.getOwnPropertyDescriptor(globalThis,"location");
  Object.defineProperty(globalThis,"location",{configurable:true,value:{origin:"http://customer.bthwani.localhost:8081"}});
  t.after(()=>previous?Object.defineProperty(globalThis,"location",previous):Reflect.deleteProperty(globalThis,"location"));
  let coerced=0;
  for(const invalid of [{toString(){coerced++;return grant}},new String(grant),[grant],null,grant+"\n",grant.slice(0,-1)+"B",grant.slice(0,-1),native]){
    assert.throws(()=>admitRequest(browser,invalid,"GET","/v1/wallets/me",undefined,undefined,"customer"),{status:401});
  }
  assert.equal(coerced,0);
  assert.equal(admitRequest(browser,grant,"GET","/v1/wallets/me",undefined,undefined,"customer").token,grant);
});

test("WLT browser configuration distinguishes absent settings from explicit disabled or foreign destinations", () => {
  assert.equal(resolveWltBrowserOrigin(undefined), browser);
  for (const configured of ["", "http://wlt.bthwani.localhost:4213", "http://foreign.invalid:3213", "http://wlt.bthwani.localhost:3213/", " http://wlt.bthwani.localhost:3213"]) {
    assert.equal(resolveWltBrowserOrigin(configured), configured);
  }
});
