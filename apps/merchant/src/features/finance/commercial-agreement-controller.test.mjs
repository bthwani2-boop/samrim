import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { WltDecisionError } from "@bthwani/wlt";
import { createCommercialAgreementController } from "./commercial-agreement-controller.ts";
import { submitAgreementDecision } from "./commercial-agreement-recovery.ts";

test("both agreement consumers pass verified workspace admission; the renderer has no independent request lifetime", () => {
  const source = name => readFileSync(new URL(name, import.meta.url), "utf8");
  assert.match(source("./commercial-agreement.tsx"), /controller\.bindWorkspace\(access\)/);
  assert.match(source("./commercial-agreement.tsx"), /useSyncExternalStore\(controller.subscribe, controller.getSnapshot, controller.getServerSnapshot\)/);
  assert.doesNotMatch(source("./commercial-agreement.tsx"), /new AbortController|setTimeout\(/);
  assert.match(source("./wallet-screen.tsx"), /<CommercialAgreement[^>]*access=\{access\}/);
  assert.match(source("../stores/merchant-store-directory.tsx"), /<CommercialAgreement[^>]*access=\{access\}/);
  assert.match(source("../navigation/merchant-workspace.tsx"), /<WalletScreen[^>]*access=\{access\}/);
});

const actorId = "merchant-a", storeId = "store-a";
const absent = { storeId, proposal: null };
const proposal = {
  storeId, proposal: { version: 3, operationId: "agreement-3", storeRelation: "DIRECT",
    feeModel: "SUBSCRIPTION", collector: "STORE_MANAGED", currency: "YER",
    commissionBasisPoints: null, subscriptionAmountYer: "9223372036854775807", subscriptionPeriodDays: 30,
    fulfillmentModes: ["CUSTOMER_PICKUP"], proposedEffectiveAt: "2026-12-02T00:00:00Z",
    reviewState: "REVIEW_APPROVED_PENDING_ACTIVATION" },
};
const turn = () => new Promise(resolve => setImmediate(resolve));
function fixture(t, submit, familyId) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-12-01T00:00:00Z") });
  const session = { actorId, role: "merchant", sessionExpiresAt: new Date(Date.now() + 120_000).toISOString(), ...(familyId === undefined ? {} : {familyId}) };
  const admitted = { foreground: true, enabled: true, busy: false, session,
    standing: { session, value: { actorId, stores: [{ id: storeId }] } } };
  let parent = { ...admitted, foreground: false };
  const listeners = new Set(), reads = [];
  const source = { getSnapshot: () => parent, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); } };
  const publish = next => { parent = next; for (const fn of [...listeners]) fn(); };
  const owner = createCommercialAgreementController(actorId, storeId,
    (actor, id, signal, initiating) => new Promise((resolve, reject) => reads.push({
      actor, id, signal, reject, resolve(value, expiresAt = Date.parse(initiating.sessionExpiresAt)) { resolve({ value, expiresAt }); },
    })), submit);
  const stop = owner.bindWorkspace(source);
  t.after(stop);
  return { admitted, listeners, reads, source, owner, stop, publish, setParent(next) { parent = next; }, view: owner.getSnapshot,
    async answer(value = absent) { reads.at(-1).resolve(value); await turn(); },
    async open(value = absent) { publish(admitted); await this.answer(value); },
  };
}

test("consent binds the current proposal, refuses overlaps and rereads owner state after submission", async t => {
  const writes = [];
  const f = fixture(t, (actor, id, draft, signal, admitted) => new Promise(resolve => writes.push({ actor, id, draft, signal, admitted, resolve })));
  await f.open(proposal);
  await f.owner.decide(f.view(), "ACCEPTED", "السبب");
  assert.equal(writes.length, 0);
  const pending = { ...proposal, proposal: { ...proposal.proposal, reviewState: "AWAITING_MERCHANT_CONSENT" } };
  f.owner.refresh(f.view());
  await f.answer(pending);
  const before = f.view();
  const first = f.owner.decide(before, "ACCEPTED", "السبب");
  assert.equal(f.view().decision, "sending");
  await f.owner.decide(before, "DECLINED", "مختلف");
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].draft, { decision: "ACCEPTED", reason: "السبب", version: 3, proposalOperationId: "agreement-3" });
  assert.equal(writes[0].actor, actorId);
  assert.equal(writes[0].id, storeId);
  assert.equal(writes[0].admitted(), true);
  writes[0].resolve();
  await first;
  assert.equal(f.view().state, "loading");
  await f.answer({ ...proposal, proposal: { ...proposal.proposal, reviewState: "AWAITING_FINANCE_REVIEW" } });
  assert.equal(f.view().review.proposal.reviewState, "AWAITING_FINANCE_REVIEW");
});

test("owner reply from a withdrawn Store is concealed and cannot refresh a replacement workspace", async t => {
  let complete, checked;
  const f = fixture(t, (_actor, _store, _draft, signal, admitted) => new Promise(resolve => { complete = resolve; checked = { signal, admitted }; }));
  const pending = { ...proposal, proposal: { ...proposal.proposal, reviewState: "AWAITING_MERCHANT_CONSENT" } };
  await f.open(pending);
  const writing = f.owner.decide(f.view(), "DECLINED", "السبب");
  f.setParent({ ...f.admitted, foreground: false });
  assert.equal(checked.admitted(), false);
  assert.equal(checked.signal.aborted, true);
  assert.equal(f.view().state, "hidden");
  f.publish(f.admitted);
  complete();
  await writing;
  assert.equal(f.reads.length, 2);
  assert.equal(f.view().state, "loading");
  await f.answer(pending);
  assert.equal(f.view().decision, undefined);
});

test("decision recovery persists the operation before dispatch and refuses changed content after interruption", async () => {
  const stored = new Map(), sent = [];
  let ids = 0;
  let authorized = true;
  const port = {
    read: async key => stored.get(key) ?? null,
    write: async (key, value) => { stored.set(key, value); },
    lock: (_key, run) => run(),
    digest: async value => createHash("sha256").update(value).digest("hex"),
    randomUUID: () => `6408a285-10ac-4657-be4f-${String(++ids).padStart(12, "0")}`,
  };
  const draft = { version: 3, proposalOperationId: "agreement-3", decision: "DECLINED", reason: "السبب الأصلي" };
  const original = await assert.rejects(submitAgreementDecision(port, actorId, storeId, draft, () => authorized, async command => {
    assert.equal(stored.size, 1);
    assert.ok(![...stored.values()][0].includes(draft.reason));
    sent.push(command);
    throw new Error("interrupted after dispatch");
  }), /interrupted/);
  assert.equal(original, undefined);
  await assert.rejects(submitAgreementDecision(port, actorId, storeId, { ...draft, reason: "سبب آخر" }, () => authorized,
    async () => assert.fail("changed payload was dispatched")), { outcome: "UNCONFIRMED" });
  await submitAgreementDecision(port, actorId, storeId, draft, () => authorized, async command => { sent.push(command); });
  assert.deepEqual(sent[0], sent[1]);
  await submitAgreementDecision({ ...port, write: async (key, value) => { stored.set(key, value); authorized = false; } },
    actorId, "store-b", draft, () => authorized, async () => assert.fail("withdrawn scope dispatched"))
    .then(() => assert.fail("withdrawn scope was admitted"), error => assert.equal(error.outcome, "NOT_SENT"));
  assert.equal(stored.size, 2);
});

test("recovery rejects corrupted stored identity and invalid new identity before dispatch", async () => {
  const draft = { version: 3, proposalOperationId: "agreement-3", decision: "ACCEPTED", reason: "exact terms" };
  const digest = value => createHash("sha256").update(value).digest("hex");
  const fingerprint = digest(JSON.stringify([draft.decision, draft.reason]));
  const uuid = "6408a285-10ac-4657-be4f-000000000001";
  for (const [saved, generated, hash] of [
    [`${fingerprint}:------------------------------------`, uuid, digest],
    [`${fingerprint}:6408a285-10ac-1657-be4f-000000000001`, uuid, digest],
    [`${fingerprint}:6408a285-10ac-4657-1e4f-000000000001`, uuid, digest],
    [`${fingerprint}:${uuid}\n`, uuid, digest],
    [null, "------------------------------------", digest],
    [null, uuid, () => "invalid digest"],
    [null, uuid, value => value.includes(actorId) ? "invalid scope digest" : digest(value)],
  ]) {
    let writes = 0, sends = 0, allocations = 0;
    const port = {
      read: async () => saved,
      write: async () => { writes++; },
      lock: (_key, run) => run(),
      digest: async value => hash(value),
      randomUUID: () => { allocations++; return generated; },
    };
    await assert.rejects(submitAgreementDecision(port, actorId, storeId, draft, () => true, async () => { sends++; }));
    assert.equal(writes, 0);
    assert.equal(sends, 0);
    if (saved !== null) assert.equal(allocations, 0);
  }
});

test("recovery refuses invalid scope and revocation at actual storage boundaries without dispatch", async () => {
  const draft = { version: 3, proposalOperationId: "agreement-3", decision: "ACCEPTED", reason: "exact terms" };
  const operationId = "6408a285-10ac-4657-be4f-000000000001";
  for (const scenario of ["invalid-actor", "invalid-store", "initial", "fingerprint", "scope-digest",
    "lock", "first-read", "second-read", "write", "readback"]) {
    const actor = scenario === "invalid-actor" ? "" : actorId;
    const store = scenario === "invalid-store" ? "invalid/store" : storeId;
    let authorized = scenario !== "initial", writes = 0, sends = 0, stored = null, reads = 0, digests = 0;
    let reached = scenario === "initial" || scenario.startsWith("invalid-");
    function revoke(point) {
      if (scenario === point) { authorized = false; reached = true; }
    }
    const port = {
      read: async () => {
        reads++;
        const value = stored;
        revoke(reads === 1 ? "first-read" : reads === 2 ? "second-read" : "readback");
        return value;
      },
      write: async (_key, record) => { writes++; stored = record; revoke("write"); },
      lock: (_key, run) => { revoke("lock"); return run(); },
      digest: async value => {
        digests++;
        revoke(digests === 1 ? "fingerprint" : "scope-digest");
        return createHash("sha256").update(value).digest("hex");
      },
      randomUUID: () => operationId,
    };
    await assert.rejects(submitAgreementDecision(port, actor, store, draft, () => authorized,
      async () => { sends++; }), { outcome: "NOT_SENT", status: 403 });
    assert.equal(reached, true, scenario);
    const afterPersistence = scenario === "write" || scenario === "readback";
    assert.equal(writes, afterPersistence ? 1 : 0, scenario);
    assert.equal(sends, 0, scenario);
    assert.equal(stored, afterPersistence
      ? createHash("sha256").update(JSON.stringify([draft.decision, draft.reason])).digest("hex") + ":" + operationId
      : null, scenario);
    if (scenario.startsWith("invalid-") || scenario === "initial") {
      assert.equal(digests, 0, scenario);
      assert.equal(reads, 0, scenario);
    }
  }
});

test("Merchant agreement does not dispatch from a silent storage acknowledgement", async () => {
  let writes = 0;
  const port = {
    read: async () => null,
    write: async () => { writes++; },
    lock: (_key, run) => run(),
    digest: async value => createHash("sha256").update(value).digest("hex"),
    randomUUID: () => "6408a285-10ac-4657-be4f-000000000001",
  };
  await assert.rejects(submitAgreementDecision(port, actorId, storeId,
    { version: 3, proposalOperationId: "agreement-3", decision: "ACCEPTED", reason: "exact terms" },
    () => true, async () => assert.fail("unconfirmed command dispatched")), { outcome: "UNCONFIRMED" });
  assert.equal(writes, 1);
});

test("recovery binds scope, fingerprint and dispatch to the same immutable draft across async storage", async () => {
  const stored = new Map(), sent = [];
  const draft = { version: 3, proposalOperationId: "agreement-3", decision: "ACCEPTED", reason: "consented exact terms" };
  const original = { ...draft };
  let ids = 0, digests = 0;
  const port = {
    read: async key => stored.get(key) ?? null,
    write: async (key, value) => { stored.set(key, value); },
    lock: async (_key, run) => {
      Object.assign(draft, { version: 4, proposalOperationId: "agreement-4", decision: "DECLINED", reason: "different terms" });
      return run();
    },
    digest: async value => {
      digests++;
      if (digests === 1) draft.reason = "changed after digest";
      return createHash("sha256").update(value).digest("hex");
    },
    randomUUID: () => `6408a285-10ac-4657-be4f-${String(++ids).padStart(12, "0")}`,
  };
  await assert.rejects(submitAgreementDecision(port, actorId, storeId, draft, () => true, async command => {
    sent.push(command);
    throw new Error("unknown outcome");
  }), /unknown outcome/);
  assert.deepEqual(sent[0], { ...original, operationId: "6408a285-10ac-4657-be4f-000000000001" });
  await submitAgreementDecision(port, actorId, storeId, original, () => true, async command => { sent.push(command); });
  assert.deepEqual(sent[1], sent[0]);
  assert.equal(ids, 1);
  assert.equal(stored.size, 1);
});

test("agreement admission is current actor and Store, with explicit absence and exact financial proposal", async t => {
  const f = fixture(t);
  const hidden = f.view();
  assert.equal(hidden, f.owner.getServerSnapshot());
  f.owner.refresh(hidden);
  f.publish({ ...f.admitted, busy: true });
  f.publish({ ...f.admitted, standing: { ...f.admitted.standing, value: { actorId, stores: [{ id: "other-store" }] } } });
  f.publish({ ...f.admitted, session: { ...f.admitted.session, actorId: "foreign" } });
  assert.equal(f.reads.length, 0);
  await f.open();
  assert.deepEqual(f.view(), { state: "ready", review: absent });
  const first = f.view();
  f.owner.refresh(first);
  const loading = f.view();
  assert.equal(loading.state, "loading");
  f.owner.refresh(loading);
  assert.equal(f.reads.length, 2);
  await f.answer(proposal);
  assert.deepEqual(f.view(), { state: "ready", review: proposal });
  assert.equal(f.view().review.proposal.subscriptionAmountYer, "9223372036854775807");
  assert.ok(Object.isFrozen(f.view()) && Object.isFrozen(f.view().review) &&
    Object.isFrozen(f.view().review.proposal) && Object.isFrozen(f.view().review.proposal.fulfillmentModes));
  f.owner.refresh(first);
  assert.equal(f.reads.length, 2);
});

test("blur, revoked Store and teardown retire requests, suppress old responses and reread on renewed admission", async t => {
  const f = fixture(t);
  f.publish(f.admitted);
  const first = f.reads[0];
  f.publish({ ...f.admitted, foreground: false });
  assert.equal(first.signal.aborted, true);
  assert.equal(f.view().state, "hidden");
  f.publish(f.admitted);
  first.resolve(proposal);
  await turn();
  assert.equal(f.view().state, "loading");
  await f.answer();
  const old = f.view();
  f.publish({ ...f.admitted, standing: { ...f.admitted.standing, value: { actorId, stores: [] } } });
  assert.equal(f.view().state, "hidden");
  f.owner.refresh(old);
  assert.equal(f.reads.length, 2);
  f.publish(f.admitted);
  const pending = f.reads.at(-1);
  f.stop();
  assert.equal(pending.signal.aborted, true);
  pending.reject(new Error("retired"));
  await turn();
  assert.equal(f.view().state, "hidden");
  assert.equal(f.listeners.size, 0);
});

test("deadline aborts current read, ignores a late reply, and explicit retry rejects foreign or malformed owner data", async t => {
  const f = fixture(t);
  f.publish(f.admitted);
  const first = f.reads[0];
  t.mock.timers.tick(8000);
  assert.equal(first.signal.aborted, true);
  const error = f.view();
  assert.equal(error.state, "error");
  f.owner.refresh(error);
  first.resolve(proposal);
  await turn();
  assert.equal(f.view().state, "loading");
  await f.answer({ ...absent, storeId: "other-store" });
  assert.equal(f.view().state, "error");
  f.owner.refresh(f.view());
  await f.answer({ ...proposal, proposal: { ...proposal.proposal, reviewState: "ACTIVE" } });
  assert.equal(f.view().state, "error");
  f.owner.refresh(f.view());
  f.reads.at(-1).reject(Error("unavailable"));
  await turn();
  assert.equal(f.view().state, "error");
  f.owner.refresh(f.view());
  await f.answer();
  assert.equal(f.view().state, "ready");
});

test("monotonic deadline rejects delayed timer delivery on both response and error", async t => {
  const f = fixture(t);
  let now = 0;
  t.mock.method(performance, "now", () => now);
  f.publish(f.admitted);
  now = 8000;
  await f.answer();
  assert.equal(f.view().state, "error");
  assert.equal(f.reads[0].signal.aborted, true);
  f.owner.refresh(f.view());
  now = 16000;
  f.reads.at(-1).reject(Error("late error"));
  await turn();
  assert.equal(f.view().state, "error");
  assert.equal(f.reads.at(-1).signal.aborted, true);
});

test("reentrant parent concealment and replacement never dispatch the superseded generation", async t => {
  const f = fixture(t);
  let first = true;
  const unsubscribe = f.owner.subscribe(() => {
    if (first && f.view().state === "loading") {
      first = false;
      f.publish({ ...f.admitted, foreground: false });
      f.publish(f.admitted);
    }
  });
  t.after(unsubscribe);
  f.publish(f.admitted);
  assert.equal(f.reads.length, 1);
  assert.equal(f.reads[0].signal.aborted, false);
  await f.answer();
  assert.equal(f.view().state, "ready");
});

test("subscription setup failure and old disposal cannot retire the replacement binding", async t => {
  const f = fixture(t);
  assert.throws(() => f.owner.bindWorkspace(f.source), /already mounted/);
  const retained = [...f.listeners][0];
  f.stop();
  assert.throws(() => f.owner.bindWorkspace({ getSnapshot: f.source.getSnapshot, subscribe() { throw Error("setup failed"); } }), /setup failed/);
  const cleanup = f.owner.bindWorkspace(f.source);
  t.after(cleanup);
  f.publish(f.admitted);
  await f.answer();
  const current = f.view();
  retained();
  f.stop();
  assert.equal(f.view(), current);
  cleanup();
  assert.equal(f.view().state, "hidden");
});

test("scope must still be admitted even when a parent update notification is delayed", async t => {
  const f = fixture(t);
  f.publish(f.admitted);
  f.setParent({ ...f.admitted, foreground: false });
  await f.answer(proposal);
  assert.equal(f.view().state, "hidden");
  assert.equal(f.reads[0].signal.aborted, true);
  f.publish(f.admitted);
  f.setParent({ ...f.admitted, enabled: false });
  f.reads.at(-1).reject(Error("owner denied"));
  await turn();
  assert.equal(f.view().state, "hidden");
  f.publish(f.admitted);
  f.setParent({ ...f.admitted, busy: true });
  t.mock.timers.tick(8000);
  assert.equal(f.view().state, "hidden");
  f.publish(f.admitted);
  await f.answer();
  f.setParent({ ...f.admitted, foreground: false });
  f.owner.refresh(f.view());
  assert.equal(f.reads.length, 4);
  f.publish({ ...f.admitted, foreground: false });
  assert.equal(f.view().state, "hidden");
});

test("retirement at deadline cannot overwrite a replacement generation", async t => {
  const f = fixture(t);
  f.publish(f.admitted);
  f.reads[0].signal.addEventListener("abort", () => {
    f.publish({ ...f.admitted, foreground: false });
    f.publish(f.admitted);
  }, { once: true });
  t.mock.timers.tick(8000);
  assert.equal(f.reads.length, 2);
  assert.equal(f.view().state, "loading");
  assert.equal(f.reads[1].signal.aborted, false);
  await f.answer();
  assert.equal(f.view().state, "ready");
});

test("authority withdrawn before dispatch suppresses the read without needing a second parent event", t => {
  const f = fixture(t);
  const unsubscribe = f.owner.subscribe(() => {
    if (f.view().state === "loading") f.setParent({ ...f.admitted, enabled: false });
  });
  t.after(unsubscribe);
  f.publish(f.admitted);
  assert.equal(f.reads.length, 0);
  assert.equal(f.view().state, "hidden");
});

test("a loading subscriber cannot dispatch after the elapsed request deadline", async t => {
  const f = fixture(t);
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const unsubscribe = f.owner.subscribe(() => {
    if (f.view().state === "loading") now = 8000;
  });
  t.after(unsubscribe);
  f.publish(f.admitted);
  assert.equal(f.reads.length, 0);
  assert.equal(f.view().state, "error");
  unsubscribe();
  f.owner.refresh(f.view());
  assert.equal(f.reads.length, 1);
  await f.answer();
  assert.equal(f.view().state, "ready");
});

test("a rendered snapshot cannot expose a revoked Store or expired session before parent notification", async t => {
  const f = fixture(t);
  await f.open(proposal);
  const ready = f.view();
  assert.equal(f.view(), ready);
  f.setParent({ ...f.admitted, standing: { ...f.admitted.standing, value: { actorId, stores: [] } } });
  assert.equal(f.view(), f.owner.getServerSnapshot());
  f.owner.refresh(ready);
  assert.equal(f.reads.length, 1);
  f.publish({ ...f.admitted, foreground: false });
  f.publish(f.admitted);
  await f.answer(proposal);
  t.mock.timers.setTime(Date.parse(f.admitted.session.sessionExpiresAt));
  assert.equal(f.view(), f.owner.getServerSnapshot());
  f.owner.refresh(ready);
  assert.equal(f.reads.length, 2);
});

test("a replacement family of the same Merchant cannot publish an in-flight financial decision", async t => {
  const family = "11111111-1111-4111-a111-111111111111", replacement = "22222222-2222-4222-a222-222222222222";
  let write;
  const f = fixture(t, (_actor,_store,_draft,signal,admitted,session) =>
    new Promise(resolve => { write={signal,admitted,session,resolve}; }), family);
  const pending = {...proposal,proposal:{...proposal.proposal,reviewState:"AWAITING_MERCHANT_CONSENT"}};
  await f.open(pending);
  const previous = f.view();
  const writing = f.owner.decide(previous,"ACCEPTED","سبب الموافقة");
  assert.equal(write.session.familyId,family);
  assert.equal(write.admitted(),true);
  const session={...f.admitted.session,familyId:replacement};
  f.publish({...f.admitted,session,standing:{...f.admitted.standing,session}});
  assert.deepEqual(f.view(),{state:"hidden"});
  assert.equal(write.admitted(),false);
  assert.equal(write.signal.aborted,true);
  write.resolve();
  await writing;
  assert.deepEqual(f.view(),{state:"hidden"});
  assert.equal(f.reads.length,1);
});

test("agreement receipt expiry cannot be extended by same-family renewal or admit a stale decision", async t => {
  let writes = 0;
  const f = fixture(t, async () => { writes++; }, "11111111-1111-4111-a111-111111111111");
  const pending = { ...proposal, proposal: { ...proposal.proposal, reviewState: "AWAITING_MERCHANT_CONSENT" } };
  f.publish(f.admitted);
  const expiresAt = Date.now() + 5000;
  f.reads[0].resolve(pending, expiresAt);
  await turn();
  const old = f.view();
  assert.equal(old.state, "ready");
  const session = { ...f.admitted.session, sessionExpiresAt: new Date(Date.now() + 240000).toISOString() };
  f.publish({ ...f.admitted, session, standing: { ...f.admitted.standing, session } });
  t.mock.timers.setTime(expiresAt);
  assert.equal(f.view().state, "hidden", "delayed timer cannot expose expired financial evidence");
  await f.owner.decide(old, "ACCEPTED", "expired");
  assert.equal(writes, 0);
  f.publish({ ...f.admitted, session, standing: { ...f.admitted.standing, session } });
  assert.equal(f.view().state, "loading");
  assert.equal(f.reads.length, 2);
  f.reads[1].resolve(pending, Date.now() - 1);
  await turn();
  assert.equal(f.view().state, "error");
  f.owner.refresh(f.view());
  f.reads[2].resolve(pending, Date.now() + 2000);
  await turn();
  assert.equal(f.view().state, "ready");
  t.mock.timers.tick(2000);
  assert.equal(f.view().state, "loading");
  assert.equal(f.reads.length, 4);
  f.reads[3].resolve(pending);
  await turn();
  assert.equal(f.view().state, "ready");
});

test("expiry during decision conceals old terms, aborts the request and ignores late acknowledgement", async t => {
  let write;
  const f = fixture(t, (_actor, _store, _draft, signal, admitted) => new Promise(resolve => { write = { signal, admitted, resolve }; }));
  f.publish(f.admitted);
  const pending = { ...proposal, proposal: { ...proposal.proposal, reviewState: "AWAITING_MERCHANT_CONSENT" } };
  f.reads[0].resolve(pending, Date.now() + 2000);
  await turn();
  const result = f.owner.decide(f.view(), "ACCEPTED", "exact");
  assert.equal(write.admitted(), true);
  t.mock.timers.tick(2000);
  assert.equal(write.signal.aborted, true);
  assert.equal(write.admitted(), false);
  assert.equal(f.view().state, "loading");
  write.resolve();
  await result;
  assert.equal(f.view().state, "loading");
  await f.answer(pending);
  assert.equal(f.view().state, "ready");
});

// The transport owner is exercised by the WLT SDK and Merchant browser tests.
// This source assertion prevents reintroducing the retired relay in either consumer.
test("Merchant financial read and decision use owner SDKs without an application relay", () => {
  const source = readFileSync(new URL("./commercial-agreement-transport.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /requestMerchantOwnerDocument|usesDirectMerchantSession|\/api\/admission/);
  assert.doesNotMatch(source, /\bfetch\s*\(/);
  assert.match(source, /createBrowserMerchantAgreement\(identity, wlt, requireMerchantBrowserSession\(actorId, session, \(\) => new WltReadError\(401\)\)\)/);
  assert.match(source, /owner\.browser\.review\(storeId, signal\)/);
  assert.match(source, /readOwnedMerchantCommercialAgreementReview\(origin, bearer, storeId, signal\)/);
  assert.match(source, /owner\.browser\.decide\(storeId, command, signal, current\)/);
  assert.match(source, /recordIsolatedMerchantAgreementDecision\(origin, bearer, storeId, command, signal\)/);
  assert.match(source, /submitAgreementDecision\(port, actorId, storeId, draft, current,/);
  assert.match(source, /const current = \(\) => !signal\.aborted && admitted\(\) && merchantSessionRemaining\(owner\.session\) > 0/);
});

test("elapsed financial evidence cannot authorize consent after wall-clock rollback", async t => {
  let mono = 0, writes = 0;
  t.mock.method(performance, "now", () => mono);
  const f = fixture(t, async () => { writes++; });
  const pending = { ...proposal, proposal: { ...proposal.proposal, reviewState: "AWAITING_MERCHANT_CONSENT" } };
  const start = Date.now();
  f.publish(f.admitted);
  f.reads[0].resolve(pending, start + 1000);
  await turn();
  const old = f.view();
  assert.equal(old.state, "ready");
  mono = 1001;
  t.mock.timers.setTime(start - 10000);
  assert.equal(f.view().state, "hidden");
  await f.owner.decide(old, "ACCEPTED", "السبب");
  assert.equal(writes, 0);
});

test("same-family replacement workspace visit conceals previous financial terms before notification",async t=>{
  const f=fixture(t);
  const first={...f.admitted,visit:{}};
  f.publish(first);
  await f.answer(proposal);
  assert.equal(f.view().state,"ready");
  const replacement={...first,visit:{}};
  f.setParent(replacement);
  assert.equal(f.view().state,"hidden");
  f.publish(replacement);
  assert.equal(f.reads.length,2);
  await f.answer(absent);
  assert.equal(f.view().review.proposal,null);
});

test("agreement UI has no owner transport and the feature has exactly one read/write admission selector", () => {
  const ui = readFileSync(new URL("./commercial-agreement.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(ui, /createBrowserMerchantAgreement|withNativeMerchantSession|resolveIdentityBrowserOrigin|resolveWltBrowserOrigin|merchantOwnerConfiguration/);
  const transport = readFileSync(new URL("./commercial-agreement-transport.ts", import.meta.url), "utf8");
  assert.equal([...transport.matchAll(/createBrowserMerchantAgreement\(/g)].length, 1);
  assert.equal([...transport.matchAll(/Platform\.OS === "web"/g)].length, 1);
});

test("agreement read and decision settlement cannot admit an expired or corrupted request during retirement", async t => {
  for (const kind of ["read-success", "read-failure", "decision-success", "decision-refusal"]) {
    for (const sample of [8100, 500, NaN]) {
      await t.test(`${kind} / ${sample}`, async t => {
        let mono = 100;
        t.mock.method(performance, "now", () => mono);
        let write;
        const f = fixture(t, (_actor, _store, _draft, signal) => new Promise((resolve, reject) => { write = { signal, resolve, reject }; }));
        const pending = { ...proposal, proposal: { ...proposal.proposal, reviewState: "AWAITING_MERCHANT_CONSENT" } };
        let signal, settle, finished;
        if (kind.startsWith("decision")) {
          await f.open(pending);
          finished = f.owner.decide(f.view(), "ACCEPTED", "exact terms");
          signal = write.signal;
          settle = kind === "decision-success" ? write.resolve : () => write.reject(new WltDecisionError("REJECTED", 403));
        } else {
          f.publish(f.admitted);
          signal = f.reads[0].signal;
          settle = kind === "read-success" ? () => f.reads[0].resolve(pending) : () => f.reads[0].reject(Error("owner unavailable"));
        }
        const clear = globalThis.clearTimeout;
        let retirement = true;
        t.mock.method(globalThis, "clearTimeout", timer => {
          clear(timer);
          if (retirement) { retirement = false; mono = sample; }
        });
        mono = 8099;
        settle();
        await finished;
        await turn();
        assert.equal(signal.aborted, true);
        assert.equal(f.reads.length, 1);
        if (kind.startsWith("decision") && Number.isFinite(sample) && sample >= 8099) {
          assert.equal(f.view().decision, "uncertain");
        } else if (kind.startsWith("read") && Number.isFinite(sample) && sample >= 8099) {
          assert.equal(f.view().state, "error");
        } else {
          assert.equal(f.view().state, "hidden");
        }
      });
    }
  }
});

test("agreement receipt crossing its original expiry during review timer installation cannot publish terms", async t => {
  let mono = 100;
  t.mock.method(performance, "now", () => mono);
  const f = fixture(t);
  f.publish(f.admitted);
  const schedule = globalThis.setTimeout;
  let retirement = true;
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => {
    if (retirement) { retirement = false; mono = 1100; }
    return schedule(fn, ms, ...args);
  });
  const states = [];
  const stop = f.owner.subscribe(() => states.push(f.view().state));
  t.after(stop);
  f.reads[0].resolve(proposal, Date.now() + 1000);
  await turn();
  assert.equal(f.reads[0].signal.aborted, true);
  assert.equal(f.view().state, "error");
  assert.deepEqual(states, ["error"]);
});

test("agreement review rejects a corrupt initial elapsed window before WLT dispatch", async t => {
  t.mock.method(performance, "now", () => -100);
  const f = fixture(t);
  f.publish(f.admitted);
  await turn();
  assert.equal(f.reads.length, 0);
  assert.notEqual(f.view().state, "ready");
});
