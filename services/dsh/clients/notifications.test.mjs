import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createBrowserActorNotifications, isNotificationId, listActorNotifications, markActorNotificationRead,
  parseNotificationPage, parseNotificationReadReceipt,
} from "./index.ts";

const actor = "recipient-a";
const bearer = Buffer.alloc(32, 13).toString("base64url");
const origin = "http://127.0.0.1:3202";
const path = "/v1/actors/me/notifications";
const item = (version, time = "2026-12-01T05:00:00.000000Z", read = false) => ({
  id: "captain-standing-" + version, kind: "CAPTAIN_STANDING_APPROVED", occurredAt: time, read,
});
const first = item(3, "2026-12-01T05:00:00.000001Z");
const last = item(2);
const page = { actorId: actor, items: [first, last], unreadCount: 2 };
const receipt = { actorId: actor, id: last.id, read: true };
const reply = (value, status = 200) => Response.json(value, { status, headers: { "Cache-Control": "no-store" } });

test("Order readiness admits its exact event family without changing the inbox or receipt shape", () => {
  const event = { ...first, id: "order-ready-" + "a".repeat(32), kind: "ORDER_READY" };
  const mixed = { ...page, items: [event, last] };
  assert.deepEqual(parseNotificationPage(mixed, actor), mixed);
  assert.deepEqual(parseNotificationReadReceipt({ ...receipt, id: event.id }, actor, event.id), { ...receipt, id: event.id });
  for (const invalid of [{ ...event, id: first.id }, { ...first, id: event.id }]) {
    assert.throws(() => parseNotificationPage({ ...mixed, items: [invalid, last] }, actor), { status: 502 });
  }
  for (const id of [event.id + "a", event.id + "\n", event.id.toUpperCase(), event.id.slice(0, -1)]) {
    assert.equal(isNotificationId(id), false);
  }
});

test("exact signed int64 notification identity and opaque recipient admission", () => {
  for (const value of [null, 2, "captain-standing-1", "captain-standing-02", "captain-standing-9223372036854775808", "captain-standing-2\n", "captain-standing-2/../read"])
    assert.equal(isNotificationId(value), false, String(value));
  for (const value of ["captain-standing-2", "captain-standing-9223372036854775807"])
    assert.equal(isNotificationId(value), true);
  for (const bad of ["", " a", "a ", "a\u0085b", "ع".repeat(65)]) {
    assert.throws(() => parseNotificationPage({ ...page, actorId: bad }, bad), { status: 502 });
    assert.throws(() => parseNotificationReadReceipt({ ...receipt, actorId: bad }, bad, last.id), { status: 502 });
  }
});

test("owner page is bounded, sorted at microsecond precision, unique and private", () => {
  assert.deepEqual(parseNotificationPage(page, actor), page);
  for (const bad of [
    null, { ...page, actorId: "recipient-b" }, { ...page, privateReason: "hidden" },
    { ...page, unreadCount: 1 }, { ...page, unreadCount: 9007199254740992 },
    { ...page, items: [last, first] }, { ...page, items: [first, first] },
    { ...page, items: [{ ...first, kind: "FAKE" }] },
    { ...page, items: [{ ...first, occurredAt: "2026-02-30T05:00:00.000000Z" }] },
    { ...page, items: [{ ...first, occurredAt: "0000-01-01T05:00:00.000000Z" }] },
    { ...page, items: [{ ...first, occurredAt: "2026-12-01T05:00:00Z" }] },
    { ...page, items: [{ ...first, read: 1 }] },
    { ...page, items: Array(1) }, { ...page, nextCursor: last.id },
    { ...page, items: Array.from({ length: 21 }, (_, i) => item(i + 2)) },
  ]) assert.throws(() => parseNotificationPage(bad, actor), { status: 502, code: "OWNER_RESPONSE_INVALID" });
  assert.throws(() => parseNotificationPage(page, actor, first.id), { status: 502 });
  const entries = Array.from({ length: 20 }, (_, i) => item(29 - i, "2026-12-01T05:00:00.000000Z"));
  const full = { actorId: actor, items: entries, unreadCount: 22, nextCursor: entries.at(-1).id };
  assert.deepEqual(parseNotificationPage(full, actor), full);
  assert.throws(() => parseNotificationPage({ ...full, nextCursor: entries[0].id }, actor), { status: 502 });
  assert.deepEqual(parseNotificationPage({ actorId: actor, items: [item(9)], unreadCount: 22 }, actor, full.nextCursor).items, [item(9)]);
  assert.throws(() => parseNotificationPage({ ...page, items: [item(10), item(9)] }, actor), { status: 502 });
});

test("read receipt must confirm the same recipient, event and state", () => {
  assert.deepEqual(parseNotificationReadReceipt(receipt, actor, last.id), receipt);
  for (const bad of [null, { ...receipt, actorId: "recipient-b" }, { ...receipt, id: first.id }, { ...receipt, read: false }, { ...receipt, extra: true }])
    assert.throws(() => parseNotificationReadReceipt(bad, actor, last.id), { status: 502 });
});

test("SDK uses only generated operations, rejects invalid context before dispatch and never retries an uncertain acknowledgement", async t => {
  const calls = [];
  const replies = [
    reply(page), reply({ actorId: actor, items: [], unreadCount: 2 }),
    reply(receipt), reply({ error: "NOT_FOUND" }, 404), reply({ error: "OPERATION_RESULT_UNKNOWN" }, 503),
    reply({ ...receipt, actorId: "recipient-b" }),
  ];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push([String(url), init.method, init.body]);
    assert.equal(init.headers.Authorization, "Bearer " + bearer);
    return replies.shift();
  });
  assert.deepEqual(await listActorNotifications(origin, bearer, actor), page);
  assert.deepEqual(await listActorNotifications(origin, bearer, actor, last.id), { actorId: actor, items: [], unreadCount: 2 });
  assert.deepEqual(await markActorNotificationRead(origin, bearer, actor, last.id), receipt);
  await assert.rejects(markActorNotificationRead(origin, bearer, actor, last.id), { status: 404, code: "NOT_FOUND" });
  for (let i = 0; i < 2; i++)
    await assert.rejects(markActorNotificationRead(origin, bearer, actor, last.id), { status: 503, code: "OPERATION_RESULT_UNKNOWN" });
  await assert.rejects(listActorNotifications(origin, "bad", actor), { status: 401 });
  await assert.rejects(listActorNotifications(origin, bearer, actor, "../private"), { status: 400 });
  await assert.rejects(markActorNotificationRead(origin, bearer, actor, "../private"), { status: 400 });
  assert.deepEqual(calls, [
    [origin + path, "GET", undefined],
    [origin + path + "?after=" + last.id, "GET", undefined],
    ...Array.from({ length: 4 }, () => [origin + path + "/" + last.id + "/read", "POST", undefined]),
  ]);
});

test("notification pages and receipts admit exact data snapshots, never property accessors", () => {
  let reads = 0;
  const accessor = (value, key) => Object.defineProperty({...value}, key, {
    enumerable: true, get() { reads++; return value[key]; },
  });
  const hidden = value => Object.defineProperty({...value}, "private", {value: true});
  const symbol = value => ({...value, [Symbol("private")]: true});
  const invalid = {status:502,code:"OWNER_RESPONSE_INVALID"};
  for (const value of [accessor(page,"actorId"), hidden(page), symbol(page),
    {...page,items:[accessor(first,"read"),last]}, {...page,items:[hidden(first),last]},
    {...page,items:Object.assign([...page.items],{private:true})},
    {...page,items:Object.defineProperty([...page.items],"0",{enumerable:true,get(){reads++;return first;}})}]) {
    assert.throws(()=>parseNotificationPage(value,actor),invalid);
  }
  for (const value of [accessor(receipt,"read"), hidden(receipt), symbol(receipt)])
    assert.throws(()=>parseNotificationReadReceipt(value,actor,last.id),invalid);
  assert.equal(reads,0);
  const incoming=structuredClone(page);
  const accepted=parseNotificationPage(incoming,actor);
  incoming.items[0].read=true;
  assert.deepEqual(accepted,page);
});

test("complete first-page readback accounts for every unread notification; later pages are partial", () => {
  const empty = { actorId: actor, items: [], unreadCount: 0 };
  assert.deepEqual(parseNotificationPage(empty, actor), empty);
  for (const bad of [
    { ...empty, unreadCount: 1 },
    { ...page, unreadCount: 3 },
    { ...page, items: [{ ...first, read: true }, { ...last, read: true }] },
  ]) assert.throws(() => parseNotificationPage(bad, actor), { status: 502, code: "OWNER_RESPONSE_INVALID" });
  const complete = { ...page, items: [{ ...first, read: true }, last], unreadCount: 1 };
  assert.deepEqual(parseNotificationPage(complete, actor), complete);
  const entries = Array.from({ length: 20 }, (_, i) => item(29 - i));
  assert.deepEqual(parseNotificationPage({ actorId: actor, items: entries, unreadCount: 20 }, actor).items, entries);
  assert.throws(() => parseNotificationPage({ actorId: actor, items: entries, unreadCount: 21 }, actor), { status: 502 });
  const partial = { actorId: actor, items: entries, unreadCount: 21, nextCursor: entries.at(-1).id };
  assert.deepEqual(parseNotificationPage(partial, actor), partial);
  const older = { actorId: actor, items: [], unreadCount: 21 };
  assert.deepEqual(parseNotificationPage(older, actor, partial.nextCursor), older);
});

test("contradictory complete notification readback fails closed at the SDK transport", async t => {
  const bad = { actorId: actor, items: [], unreadCount: 1 };
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push([String(url), init.method]);
    return reply(bad);
  });
  await assert.rejects(listActorNotifications(origin, bearer, actor), { status: 502, code: "OWNER_RESPONSE_INVALID" });
  assert.deepEqual(await listActorNotifications(origin, bearer, actor, last.id), bad);
  assert.deepEqual(calls, [[origin + path, "GET"], [origin + path + "?after=" + last.id, "GET"]]);
});

test("browser notification SDK binds both operations to the originating role and family", async t => {
  const identity = "http://identity.bthwani.localhost:3211";
  const dsh = "http://dsh.bthwani.localhost:3212";
  const familyId = "12345678-1234-4234-8234-123456789abc";
  const replacement = "12345678-1234-4234-8234-123456789abd";
  const grant = Buffer.alloc(68, 7).toString("base64url");
  const old = Object.getOwnPropertyDescriptor(globalThis, "location");
  t.after(() => old ? Object.defineProperty(globalThis, "location", old) : Reflect.deleteProperty(globalThis, "location"));
  for (const role of ["captain", "customer"]) {
    Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://" + role + ".bthwani.localhost:" + (role === "captain" ? "8083" : "8081") } });
    const session = { actorId: actor, role, sessionExpiresAt: new Date(Date.now()+60000).toISOString() };
    let current = familyId, replaceAfter = false;
    const operations = [];
    const calls = [];
    const mock = t.mock.method(globalThis, "fetch", async (url, init) => {
      if (url === identity + "/v1/browser/sessions/current") return reply({ enabled: true, renewalRequired: false, session, familyId: current });
      if (url === identity + "/v1/browser/sessions/owner-grant") {
        operations.push(init.headers["X-Bthwani-Owner-Operation"]);
        assert.equal(init.headers["X-Session-Context"], role + ":" + actor + ":" + familyId);
        return reply({ grant, expiresAt: new Date(Date.now()+15000).toISOString() });
      }
      assert.equal(init.credentials, "omit");
      assert.equal(init.headers.Authorization, "Bearer " + grant);
      assert.equal(init.body, undefined);
      calls.push([url, init.method]);
      if (replaceAfter) current = replacement;
      return reply(init.method === "GET" ? page : receipt);
    });
    const inbox = createBrowserActorNotifications(identity,dsh,{...session,familyId});
    const signal = new AbortController().signal;
    assert.deepEqual((await inbox.list(signal)).value,page);
    assert.deepEqual((await inbox.acknowledge(signal,last.id)).value,receipt);
    assert.deepEqual(operations,["listCurrentActorNotifications","markCurrentActorNotificationRead"]);
    assert.deepEqual(calls,[[dsh+path,"GET"],[dsh+path+"/"+last.id+"/read","POST"]]);
    assert.throws(()=>inbox.acknowledge(signal,"captain-standing-02"),{status:400});
    if(role==="captain") assert.throws(()=>inbox.list(signal,undefined,true),{status:400});
    replaceAfter = true;
    await assert.rejects(inbox.acknowledge(signal,last.id),{code:"OPERATION_RESULT_UNKNOWN"});
    await assert.rejects(inbox.list(signal),{code:"SESSION_CONTEXT_CHANGED"});
    assert.equal(calls.length,3);
    mock.mock.restore();
  }
});

test("every admitted notification projection retains its detached facts and immutable membership", async t => {
  const entries = Array.from({ length: 20 }, (_, i) => item(29 - i));
  const source = { actorId: actor, items: entries, unreadCount: 22, nextCursor: entries.at(-1).id };
  const result = parseNotificationPage(source, actor);
  const empty = parseNotificationPage({ actorId: actor, items: [], unreadCount: 0 }, actor);
  const read = parseNotificationReadReceipt(receipt, actor, last.id);
  assert.equal(Reflect.set(result, "actorId", "recipient-b"), false);
  assert.equal(Reflect.set(result, "unreadCount", 0), false);
  assert.equal(Reflect.deleteProperty(result, "nextCursor"), false);
  assert.equal(Reflect.set(result.items, "0", last), false);
  assert.equal(Reflect.set(result.items[0], "read", true), false);
  assert.equal(Reflect.set(empty.items, "0", last), false);
  assert.equal(Reflect.set(read, "read", false), false);
  assert.equal(Reflect.set(read, "id", first.id), false);
  entries[0].read = true;
  assert.equal(result.items[0].read, false);
  assert.equal(result.unreadCount, 22);
  const replies = [reply(page), reply(receipt)];
  t.mock.method(globalThis, "fetch", async () => replies.shift());
  const livePage = await listActorNotifications(origin, bearer, actor);
  const liveReceipt = await markActorNotificationRead(origin, bearer, actor, last.id);
  assert.ok(Object.isFrozen(livePage));
  assert.ok(Object.isFrozen(livePage.items));
  assert.ok(livePage.items.every(Object.isFrozen));
  assert.ok(Object.isFrozen(liveReceipt));
});
