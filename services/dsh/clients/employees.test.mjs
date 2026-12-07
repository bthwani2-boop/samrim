import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createBrowserEmployees, DshPublicError, getCompanyEmployee, getCompanyEmployeeRegistrationAudit, isCompanyEmployeeId,
  listCompanyEmployees, registerCompanyEmployee,
} from "./index.ts";

const owner = "http://127.0.0.1:3202";
const token = Buffer.alloc(32, 7).toString("base64url");
const id = index => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
const employee = index => ({
  id: id(index), displayName: `Employee ${index}`, department: "Operations",
  jobTitle: "Coordinator", startDate: "2026-11-20", endDate: null, version: 1,
});
const json = (body, status = 200) => Response.json(body, {
  status, headers: { "Cache-Control": "no-store" },
});
async function rejects(call, status, code) {
  await assert.rejects(call, error =>
    error instanceof DshPublicError && error.status === status && error.code === code);
}

test("employee IDs are canonical UUIDs, not path or query fragments", () => {
  assert.equal(isCompanyEmployeeId(id(1)), true);
  for (const bad of [null, {}, "../private", id(1).replace("4000", "4abc").toUpperCase(), `${id(1)}?all=true`]) {
    assert.equal(isCompanyEmployeeId(bad), false);
  }
});

test("employee pagination uses authorized, uncached DSH reads and preserves exact cursor", async t => {
  const items = Array.from({ length: 30 }, (_, index) => employee(index + 1));
  const captured = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    captured.push({ url: new URL(url), options });
    return json({ items, nextCursor: items.at(-1).id });
  });
  assert.deepEqual(await listCompanyEmployees(owner, token, id(0)), {
    items, nextCursor: items.at(-1).id,
  });
  assert.equal(captured.length, 1);
  assert.equal(captured[0].url.pathname, "/v1/operators/employees");
  assert.equal(captured[0].url.searchParams.get("cursor"), id(0));
  assert.equal(captured[0].options.method, "GET");
  assert.equal(captured[0].options.redirect, "error");
  assert.equal(captured[0].options.credentials, "omit");
  assert.equal(captured[0].options.cache, "no-store");
  assert.equal(captured[0].options.headers.Authorization, `Bearer ${token}`);
});

test("employee list fails closed on unscoped, reordered or malformed owner rows", async t => {
  let data = { items: [employee(1)], nextCursor: null };
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => { calls++; return json(data); });
  for (const bad of [
    { items: [employee(2), employee(1)], nextCursor: null },
    { items: [employee(1), employee(1)], nextCursor: null },
    { items: [{ ...employee(1), privateSalaryYer: 5000 }], nextCursor: null },
    { items: [{ ...employee(1), startDate: "2026-02-30" }], nextCursor: null },
    { items: [{ ...employee(1), endDate: "2026-11-19" }], nextCursor: null },
    { items: [employee(1)] },
    { items: [employee(1)], nextCursor: id(1) },
    { items: [], nextCursor: id(1) },
    { items: [employee(1)], nextCursor: null, secret: "hidden" },
  ]) {
    data = bad;
    await rejects(() => listCompanyEmployees(owner, token), 502, "OWNER_RESPONSE_INVALID");
  }
  await rejects(() => listCompanyEmployees(owner, token, "../private"), 400, "EMPLOYEE_QUERY_INVALID");
  assert.equal(calls, 9, "invalid cursors must never dispatch a request");
});

test("individual employee lookup validates path, identity, owner scope and 403", async t => {
  let response = json(employee(1));
  const paths = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    paths.push(new URL(url).pathname);
    assert.equal(options.credentials, "omit");
    return response;
  });
  assert.deepEqual(await getCompanyEmployee(owner, token, id(1)), employee(1));
  assert.deepEqual(paths, [`/v1/operators/employees/${id(1)}`]);
  response = json(employee(2));
  await rejects(() => getCompanyEmployee(owner, token, id(1)), 502, "OWNER_RESPONSE_INVALID");
  response = json({ code: "EMPLOYEE_SCOPE_FORBIDDEN" }, 403);
  await rejects(() => getCompanyEmployee(owner, token, id(1)), 403, "EMPLOYEE_SCOPE_FORBIDDEN");
  await rejects(() => getCompanyEmployee(owner, token, "other/employee"), 400, "EMPLOYEE_QUERY_INVALID");
  assert.equal(paths.length, 3);
});

test("registration audit reads only the selected employee and rejects unsafe owner output", async t => {
  const audit = { employeeId: id(1), registeredByActorId: "operator-a", recordedAt: "2026-11-24T01:00:00.123456Z" };
  let response = json(audit);
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls++;
    assert.equal(new URL(url).pathname, `/v1/operators/employees/${id(1)}/registration-audit`);
    assert.equal(new URL(url).search, "");
    assert.equal(options.method, "GET");
    assert.equal(options.headers.Authorization, `Bearer ${token}`);
    assert.equal(options.cache, "no-store");
    return response;
  });
  assert.deepEqual(await getCompanyEmployeeRegistrationAudit(owner, token, id(1)), audit);
  for (const invalid of [
    { ...audit, employeeId: id(2) }, { ...audit, registeredByActorId: "" },
    { ...audit, recordedAt: "2026-02-30T01:00:00Z" }, { ...audit, requestHash: "hidden" },
  ]) {
    response = json(invalid);
    await rejects(() => getCompanyEmployeeRegistrationAudit(owner, token, id(1)), 502, "OWNER_RESPONSE_INVALID");
  }
  response = json({ code: "EMPLOYEE_SCOPE_FORBIDDEN" }, 403);
  await rejects(() => getCompanyEmployeeRegistrationAudit(owner, token, id(1)), 403, "EMPLOYEE_SCOPE_FORBIDDEN");
  response = json({ code: "EMPLOYEE_NOT_FOUND" }, 404);
  await rejects(() => getCompanyEmployeeRegistrationAudit(owner, token, id(1)), 404, "EMPLOYEE_NOT_FOUND");
  await rejects(() => getCompanyEmployeeRegistrationAudit(owner, token, "../other"), 400, "EMPLOYEE_QUERY_INVALID");
  assert.equal(calls, 7);
});

test("employee registration sends one idempotent authenticated write and validates the owner result", async t => {
  const input = { operationId: id(10), displayName: "Nadia",
    department: "Support", jobTitle: "Agent", startDate: "2026-11-20" };
  const calls = [];
  let response = json({ id: id(20) });
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push({ pathname: new URL(url).pathname, options });
    return response;
  });
  assert.equal(await registerCompanyEmployee(owner, token, input), id(20));
  assert.equal(calls[0].pathname, "/v1/operators/employees");
  assert.equal(calls[0].options.method, "POST");
  assert.equal(calls[0].options.credentials, "omit");
  assert.equal(calls[0].options.redirect, "error");
  assert.deepEqual(JSON.parse(calls[0].options.body), input);
  response = json({ id: id(20), actorId: "not-an-admission" });
  await rejects(() => registerCompanyEmployee(owner, token, input), 502, "OPERATION_RESULT_UNKNOWN");
  response = json({ code: "EMPLOYEE_OPERATION_REUSED" }, 409);
  await rejects(() => registerCompanyEmployee(owner, token, input), 409, "EMPLOYEE_OPERATION_REUSED");
  for (const bad of [
    { ...input, operationId: "new-key" },
    { ...input, displayName: "" },
    { ...input, startDate: "2026-02-30" },
  ]) {
    await rejects(() => registerCompanyEmployee(owner, token, bad), 400, "EMPLOYEE_REGISTRATION_INVALID");
  }
  assert.equal(calls.length, 3, "invalid registration is rejected before dispatch");
});

test("unconfirmed employee writes do not retry or report success on network loss and 503", async t => {
  let failMode = "network";
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    if (failMode === "network") throw new Error("lost response after commit");
    return json({ code: "OWNER_UNAVAILABLE" }, 503);
  });
  const input = { operationId: id(11), displayName: "Nadia",
    department: "Support", jobTitle: "Agent", startDate: "2026-11-20" };
  await rejects(() => registerCompanyEmployee(owner, token, input), 0, "OPERATION_RESULT_UNKNOWN");
  failMode = "server";
  await rejects(() => registerCompanyEmployee(owner, token, input), 503, "OPERATION_RESULT_UNKNOWN");
  assert.equal(calls, 2, "each explicit submission dispatches exactly one write");
});


test("Merchant employee API preserves exact Store scope and reuses employee validation", async t => {
  const input = { operationId: id(10), displayName: "Nadia", department: "Support", jobTitle: "Agent", startDate: "2026-11-20" };
  const paths = [];
  const audit = { employeeId:id(1), registeredByActorId:"merchant-a", recordedAt:"2026-11-24T01:00:00Z" };
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const path = new URL(url).pathname;
    paths.push(path);
    assert.equal(options.headers.Authorization, "Bearer " + token);
    assert.equal(options.cache,"no-store");
    if (options.method === "POST") {
      assert.deepEqual(JSON.parse(options.body),input);
      return json({id:id(1)});
    }
    if (path.endsWith("/registration-audit")) return json(audit);
    if (path.endsWith("/"+id(1))) return json(employee(1));
    return json({items:[employee(1)],nextCursor:null});
  });
  const { listMerchantEmployees, getMerchantEmployee, registerMerchantEmployee, getMerchantEmployeeRegistrationAudit } = await import("./employees.ts");
  assert.deepEqual(await listMerchantEmployees(owner,token,"store-a"),{items:[employee(1)],nextCursor:null});
  assert.deepEqual(await getMerchantEmployee(owner,token,"store-a",id(1)),employee(1));
  assert.deepEqual(await getMerchantEmployeeRegistrationAudit(owner,token,"store-a",id(1)),audit);
  assert.equal(await registerMerchantEmployee(owner,token,"store-a",input),id(1));
  await rejects(()=>listMerchantEmployees(owner,token,"../other"),400,"EMPLOYEE_QUERY_INVALID");
  await rejects(()=>registerMerchantEmployee(owner,token,"store-a",{...input,employerId:"merchant-b"}),400,"EMPLOYEE_REGISTRATION_INVALID");
  assert.deepEqual(paths,["/v1/stores/store-a/employees","/v1/stores/store-a/employees/"+id(1),"/v1/stores/store-a/employees/"+id(1)+"/registration-audit","/v1/stores/store-a/employees"]);
});


// Both renderer hosts use this public DSH recovery protocol. A shared storage
// generation is retained after settlement to invalidate stale tabs.
test("employee recovery normalizes payload, preserves legacy pending identity, and isolates actors and employers", async () => {
  const dsh = await import("./index.ts");
  assert.equal(typeof dsh.openEmployeeRegistrationRecovery, "function", "shared recovery API is missing");
  const { createHash, randomUUID } = await import("node:crypto");
  const records = new Map();
  const port = {
    read: async key => records.get(key) ?? null,
    write: async (key, value) => { records.set(key, value); },
    lock: async (_key, action) => action(),
    digest: async text => createHash("sha256").update(text).digest("hex"),
    randomUUID,
  };
  const fields = { displayName: " Employee ", department: "Operations", jobTitle: "Coordinator", startDate: "2026-11-20" };
  const normalized = { ...fields, displayName: "Employee" };
  const first = await dsh.openEmployeeRegistrationRecovery(port, "merchant", "actor-a");
  const legacyKey = "bthwani.merchant.employee-attempt." + await port.digest(JSON.stringify(["actor-a", "employee-registration"]));
  assert.equal(first.key, legacyKey);
  const fingerprint = await port.digest(JSON.stringify(Object.values(normalized)));
  records.set(legacyKey, JSON.stringify({ fingerprint, operationId: id(1) }));
  const reopened = await dsh.openEmployeeRegistrationRecovery(port, "merchant", "actor-a");
  const claim = await dsh.claimEmployeeRegistration(port, reopened, fields);
  assert.equal(claim.status, "claimed");
  assert.equal(claim.replay, true);
  assert.deepEqual(claim.input, { ...normalized, operationId: id(1) });
  assert.equal((await dsh.claimEmployeeRegistration(port, claim.recovery, { ...fields, displayName: "Different" })).status, "mismatch");
  for (const [surface, actor] of [["company", "actor-a"], ["merchant", "actor-b"]]) {
    const other = await dsh.openEmployeeRegistrationRecovery(port, surface, actor);
    assert.notEqual(other.key, legacyKey);
    assert.equal(other.attempt, null);
  }
  assert.doesNotMatch(records.get(legacyKey), /Employee|Operations|Coordinator|2026-11-20|actor-a/);
});

test("employee recovery serializes claims and rejects stale tabs even after owner confirmation", async () => {
  const dsh = await import("./index.ts");
  assert.equal(typeof dsh.claimEmployeeRegistration, "function", "shared claim API is missing");
  const { createHash, randomUUID } = await import("node:crypto");
  const records = new Map();
  let queue = Promise.resolve();
  const port = {
    read: async key => records.get(key) ?? null,
    write: async (key, value) => { records.set(key, value); },
    lock: (_key, action) => { const result = queue.then(action); queue = result.then(() => {}, () => {}); return result; },
    digest: async text => createHash("sha256").update(text).digest("hex"),
    randomUUID,
  };
  const draft = { displayName: "Employee", department: "Operations", jobTitle: "Coordinator", startDate: "2026-11-20" };
  const initial = await dsh.openEmployeeRegistrationRecovery(port, "company", "actor-a");
  const [one, two] = await Promise.all([dsh.claimEmployeeRegistration(port, initial, draft), dsh.claimEmployeeRegistration(port, initial, draft)]);
  assert.equal(one.status, "claimed");
  assert.equal(two.status, "changed");
  const settled = await dsh.settleEmployeeRegistration(port, one.recovery, "confirmed", one.replay);
  assert.equal(settled.attempt.settled, true);
  assert.equal((await dsh.claimEmployeeRegistration(port, initial, draft)).status, "changed");
  const next = await dsh.claimEmployeeRegistration(port, settled, draft);
  assert.equal(next.status, "claimed");
  assert.notEqual(next.input.operationId, one.input.operationId);
  const uncertain = await dsh.settleEmployeeRegistration(port, next.recovery, "denied", next.replay);
  assert.deepEqual(uncertain, next.recovery);
  const resumed = await dsh.openEmployeeRegistrationRecovery(port, "company", "actor-a");
  const replay = await dsh.claimEmployeeRegistration(port, resumed, draft);
  assert.equal(replay.input.operationId, next.input.operationId);
  assert.deepEqual(await dsh.settleEmployeeRegistration(port, replay.recovery, "invalid", true), replay.recovery);
  records.set(initial.key, JSON.stringify({ fingerprint: "bad", operationId: id(1) }));
  await assert.rejects(dsh.openEmployeeRegistrationRecovery(port, "company", "actor-a"), /recovery/i);
});


test("employee recovery does not persist a new attempt when cancelled during the locked read", async () => {
  const { openEmployeeRegistrationRecovery, claimEmployeeRegistration } = await import("./index.ts");
  const { createHash, randomUUID } = await import("node:crypto");
  const controller = new AbortController();
  const records = new Map();
  let abortOnRead = false;
  const port = {
    read: async key => {
      if (abortOnRead) controller.abort();
      return records.get(key) ?? null;
    },
    write: async (key, value) => { records.set(key, value); },
    lock: async (_key, action) => action(),
    digest: async text => createHash("sha256").update(text).digest("hex"),
    randomUUID,
  };
  const draft = { displayName: "Employee", department: "Operations", jobTitle: "Coordinator", startDate: "2026-11-20" };
  const recovery = await openEmployeeRegistrationRecovery(port, "merchant", "actor-a");
  abortOnRead = true;
  await assert.rejects(claimEmployeeRegistration(port, recovery, draft, controller.signal), { name: "AbortError" });
  assert.equal(records.size, 0, "cancelled read must not create a pending operation");
  abortOnRead = false;
  const reopened = await openEmployeeRegistrationRecovery(port, "merchant", "actor-a");
  const next = await claimEmployeeRegistration(port, reopened, { ...draft, displayName: "Corrected" });
  assert.equal(next.status, "claimed");
  assert.equal(next.replay, false);
});

test("employee recovery retains an opaque attempt when cancellation occurs during persistence", async () => {
  const { openEmployeeRegistrationRecovery, claimEmployeeRegistration } = await import("./index.ts");
  const { createHash, randomUUID } = await import("node:crypto");
  const controller = new AbortController();
  const records = new Map();
  const port = {
    read: async key => records.get(key) ?? null,
    write: async (key, value) => { records.set(key, value); controller.abort(); },
    lock: async (_key, action) => action(),
    digest: async text => createHash("sha256").update(text).digest("hex"),
    randomUUID,
  };
  const draft = { displayName: "Employee", department: "Operations", jobTitle: "Coordinator", startDate: "2026-11-20" };
  const recovery = await openEmployeeRegistrationRecovery(port, "merchant", "actor-a");
  await assert.rejects(claimEmployeeRegistration(port, recovery, draft, controller.signal), { name: "AbortError" });
  const reopened = await openEmployeeRegistrationRecovery(port, "merchant", "actor-a");
  assert.ok(reopened.attempt);
  assert.equal((await claimEmployeeRegistration(port, reopened, { ...draft, displayName: "Different" })).status, "mismatch");
  const replay = await claimEmployeeRegistration(port, reopened, draft);
  assert.equal(replay.status, "claimed");
  assert.equal(replay.replay, true);
  assert.equal(replay.input.operationId, reopened.attempt.operationId);
});

test("registration outcomes retire only a verified validation rejection, not an arbitrary HTTP 400", async () => {
  const { employeeRegistrationErrorOutcome } = await import("./index.ts");
  assert.equal(employeeRegistrationErrorOutcome(new DshPublicError(400, "EMPLOYEE_REGISTRATION_INVALID")), "invalid");
  assert.equal(employeeRegistrationErrorOutcome(new DshPublicError(400, "OWNER_RESPONSE_INVALID")), "unknown");
  assert.equal(employeeRegistrationErrorOutcome(new DshPublicError(400, "EMPLOYEE_QUERY_INVALID")), "unknown");
  assert.equal(employeeRegistrationErrorOutcome(new DshPublicError(401, "UNAUTHENTICATED")), "denied");
  assert.equal(employeeRegistrationErrorOutcome(new DshPublicError(409, "EMPLOYEE_OPERATION_REUSED")), "conflict");
  assert.equal(employeeRegistrationErrorOutcome(new DshPublicError(503, "OPERATION_RESULT_UNKNOWN")), "unknown");
});

test("employee audit admits exactly the DSH owner actor reference domain", async t => {
  const { parseEmployeeRegistrationAudit } = await import("./employees.ts");
  const event = { employeeId: id(1), registeredByActorId: "actor-a", recordedAt: "2026-11-24T01:00:00Z" };
  let response = json(event);
  t.mock.method(globalThis, "fetch", async () => response);
  for (const actor of ["a".repeat(128), "\u0639".repeat(64), "\uFEFFactor", "\uFFFD"]) {
    const value = { ...event, registeredByActorId: actor };
    response = json(value);
    assert.deepEqual(parseEmployeeRegistrationAudit(value, id(1)), value);
    assert.deepEqual(await getCompanyEmployeeRegistrationAudit(owner, token, id(1)), value);
  }
  for (const actor of ["a".repeat(129), "\u0639".repeat(65), " actor", "actor\u0085", "actor\u0000", "\uD800", "", 42]) {
    const value = { ...event, registeredByActorId: actor };
    response = json(value);
    assert.throws(() => parseEmployeeRegistrationAudit(value, id(1)), { code: "OWNER_RESPONSE_INVALID" });
    await rejects(() => getCompanyEmployeeRegistrationAudit(owner, token, id(1)), 502, "OWNER_RESPONSE_INVALID");
  }
});

test("employee request and receipt boundaries reject non-scalar text and malformed selectors", async t => {
  const { parseEmployeePage, parseEmployeeDetail, listMerchantEmployees, validEmployeeRegistration } = await import("./employees.ts");
  const input = { operationId: id(10), displayName: "Example", department: "Support", jobTitle: "Agent", startDate: "2026-11-20" };
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => { calls++; return json({ id: id(20) }); });
  for (const field of ["displayName", "department", "jobTitle"]) {
    const invalid = { ...input, [field]: "\uD800" };
    assert.equal(validEmployeeRegistration(invalid), false);
    await rejects(() => registerCompanyEmployee(owner, token, invalid), 400, "EMPLOYEE_REGISTRATION_INVALID");
    assert.throws(() => parseEmployeeDetail({ ...employee(1), [field]: "\uD800" }, id(1)), { code: "OWNER_RESPONSE_INVALID" });
  }
  assert.throws(() => parseEmployeePage({ items: [employee(1)], nextCursor: null }, ""), { code: "OWNER_RESPONSE_INVALID" });
  await rejects(() => listMerchantEmployees(owner, token, ["store-a"]), 400, "EMPLOYEE_QUERY_INVALID");
  assert.equal(calls, 0);
});

test("employee recovery rejects noncanonical actors and unknown employers before storage access", async () => {
  const { openEmployeeRegistrationRecovery } = await import("./index.ts");
  const { createHash } = await import("node:crypto");
  let reads = 0, digests = 0, locks = 0, held = false;
  const port = {
    read: async () => { assert.ok(held); reads++; return null; },
    lock: async (_key, action) => { locks++; held = true; try { return await action(); } finally { held = false; } },
    digest: async value => { digests++; return createHash("sha256").update(value).digest("hex"); },
  };
  for (const actor of ["", " actor", "a\u0000b", "a\u0085b", "\uD800", "م".repeat(65), 42]) {
    await assert.rejects(openEmployeeRegistrationRecovery(port, "merchant", actor));
  }
  for (const employer of ["other", "", null, 42]) {
    await assert.rejects(openEmployeeRegistrationRecovery(port, employer, "actor-a"));
  }
  assert.equal(reads, 0);
  assert.equal(digests, 0);
  assert.equal(locks, 0);
  for (const actor of ["actor-a", "\uFEFFactor", "م".repeat(64), "😀".repeat(32)]) {
    for (const employer of ["company", "merchant"]) {
      const recovered = await openEmployeeRegistrationRecovery(port, employer, actor);
      const expected = createHash("sha256").update(JSON.stringify([actor, "employee-registration"])).digest("hex");
      assert.equal(recovered.key, "bthwani." + (employer === "company" ? "operator" : "merchant") + ".employee-attempt." + expected);
    }
  }
  await assert.rejects(openEmployeeRegistrationRecovery({ ...port, digest: async () => "../invalid" }, "merchant", "actor-a"));
  assert.deepEqual([reads, locks], [16, 8]);
});

test("employee recovery distinguishes confirmed owner outcomes from ambiguous failures", async () => {
  const { employeeRegistrationErrorOutcome } = await import("./index.ts");
  const unrelated = Object.assign(new Error("unrelated failure"), { status: 401, code: "UNAUTHORIZED" });
  for (const error of [unrelated, null, { status: 401 }, { status: 403, code: "FORBIDDEN" },
    new DshPublicError(401, "OPERATION_RESULT_UNKNOWN"), new DshPublicError(403, "STORE_OPERATION_FAILED"),
    new DshPublicError(409, "EMPLOYEE_CONFLICT"), new DshPublicError(409, "OPERATION_RESULT_UNKNOWN"),
    new DshPublicError(400, "INVALID_REQUEST")]) {
    assert.equal(employeeRegistrationErrorOutcome(error), "unknown");
  }
  for (const error of [new DshPublicError(401, "UNAUTHENTICATED"),
    new DshPublicError(403, "EMPLOYEE_SCOPE_FORBIDDEN"), new DshPublicError(403, "MERCHANT_CONTEXT_CHANGED"),
    new DshPublicError(403, "FORBIDDEN")]) {
    assert.equal(employeeRegistrationErrorOutcome(error), "denied");
  }
  assert.equal(employeeRegistrationErrorOutcome(new DshPublicError(409, "EMPLOYEE_OPERATION_REUSED")), "conflict");
});

test("employee recovery refuses invalid digest and cancelled claim before persisting an operation", async () => {
  const { openEmployeeRegistrationRecovery, claimEmployeeRegistration, employeeRegistrationErrorOutcome } = await import("./index.ts");
  const { createHash, randomUUID } = await import("node:crypto");
  let reads = 0, writes = 0, locks = 0;
  const port = {
    read: async () => { reads++; return null; },
    write: async () => { writes++; },
    lock: async (_key, action) => { locks++; return action(); },
    digest: async value => createHash("sha256").update(value).digest("hex"),
    randomUUID,
  };
  const recovery = await openEmployeeRegistrationRecovery(port, "company", "actor-a");
  const draft = { displayName: "Employee", department: "Operations", jobTitle: "Coordinator", startDate: "2026-11-20" };
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(claimEmployeeRegistration(port, recovery, draft, controller.signal), { name: "AbortError" });
  await assert.rejects(claimEmployeeRegistration({ ...port, digest: async () => 42 }, recovery, draft), /digest/);
  await assert.rejects(claimEmployeeRegistration({ ...port, digest: async () => "x" }, recovery, draft), /digest/);
  assert.deepEqual([reads, writes, locks], [2, 0, 1]);
  assert.equal(employeeRegistrationErrorOutcome(new DshPublicError(401, "UNAUTHORIZED")), "denied");
  assert.equal(employeeRegistrationErrorOutcome(new Error("network")), "unknown");
  assert.equal(employeeRegistrationErrorOutcome(Object.assign(new Error("network"), { status: 401 })), "unknown");
  assert.equal(employeeRegistrationErrorOutcome(Object.assign(new Error("network"), { status: 403, code: "UNAUTHORIZED" })), "unknown");
});

test("employee recovery preserves newer generations and confirms settlement only once", async () => {
  const { openEmployeeRegistrationRecovery, claimEmployeeRegistration, settleEmployeeRegistration } = await import("./index.ts");
  const { createHash, randomUUID } = await import("node:crypto");
  const records = new Map();
  let writes = 0;
  const port = {
    read: async key => records.get(key) ?? null,
    write: async (key, value) => { writes++; records.set(key, value); },
    lock: async (_key, action) => action(),
    digest: async value => createHash("sha256").update(value).digest("hex"),
    randomUUID,
  };
  const draft = { displayName: "Employee", department: "Operations", jobTitle: "Coordinator", startDate: "2026-11-20" };
  const initial = await openEmployeeRegistrationRecovery(port, "merchant", "actor-a");
  await assert.rejects(settleEmployeeRegistration(port, initial, "confirmed", false), /pending/);
  assert.equal((await claimEmployeeRegistration(port, initial, { ...draft, displayName: "" })).status, "invalid");
  assert.equal(writes, 0);
  const first = await claimEmployeeRegistration(port, initial, draft);
  for (const outcome of ["denied", "conflict", "unknown"]) {
    assert.deepEqual(await settleEmployeeRegistration(port, first.recovery, outcome, false), first.recovery);
  }
  assert.deepEqual(await settleEmployeeRegistration(port, first.recovery, "invalid", true), first.recovery);
  const settled = await settleEmployeeRegistration(port, first.recovery, "confirmed", false);
  assert.deepEqual(await settleEmployeeRegistration(port, first.recovery, "confirmed", true), settled);
  assert.equal(writes, 2);
  await assert.rejects(settleEmployeeRegistration(port, settled, "confirmed", false), /pending/);
  const next = await claimEmployeeRegistration(port, settled, draft);
  assert.equal(next.status, "claimed");
  await assert.rejects(settleEmployeeRegistration(port, first.recovery, "confirmed", false), /changed/);
  assert.deepEqual((await openEmployeeRegistrationRecovery(port, "merchant", "actor-a")).attempt, next.recovery.attempt);
  assert.equal(writes, 3);
});

test("employee wire text follows the owner Unicode scalar and normalization domain", async t => {
  const { normalizeEmployeeRegistrationDraft, validEmployeeRegistration, parseEmployeeDetail, parseEmployeePage } = await import("./index.ts");
  const draft = { displayName: "Name", department: "Ops", jobTitle: "Role", startDate: "2026-11-20" };
  const input = { ...draft, operationId: id(1) };
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    calls++;
    assert.equal(JSON.parse(options.body).displayName, "Name");
    return json({ id: id(2) });
  });
  for (const space of ["\u0085", "\u00a0", "\u2007", "\u202f", "\u3000", "\t"]) {
    const raw = { ...draft, displayName: space + "Name" + space };
    assert.deepEqual(normalizeEmployeeRegistrationDraft(raw), draft);
    assert.equal(validEmployeeRegistration({ ...raw, operationId: id(1) }), true);
    await registerCompanyEmployee(owner, token, { ...raw, operationId: id(1) });
    assert.throws(() => parseEmployeeDetail({ ...employee(1), displayName: raw.displayName }, id(1)), { code: "OWNER_RESPONSE_INVALID" });
  }
  for (const value of ["\uFEFF", "\uFEFFName", "Name\uFEFF", "\u{1F600}".repeat(120), "م".repeat(120)]) {
    assert.equal(validEmployeeRegistration({ ...input, displayName: value }), true);
    const row = { ...employee(1), displayName: value };
    assert.deepEqual(parseEmployeeDetail(row, id(1)), row);
  }
  for (const value of ["\u0085", "Name\u0085X", "Name\nX", "\u0000", "\uFFFD", "\uD800", "\u{1F600}".repeat(121)]) {
    assert.equal(validEmployeeRegistration({ ...input, displayName: value }), false);
    const row = { ...employee(1), displayName: value };
    assert.throws(() => parseEmployeeDetail(row, id(1)), { code: "OWNER_RESPONSE_INVALID" });
    assert.throws(() => parseEmployeePage({ items: [row], nextCursor: null }), { code: "OWNER_RESPONSE_INVALID" });
  }
  assert.equal(calls, 6);
});

test("employee recovery retains old trimmed payload and creates new owner-normalized generations", async () => {
  const { openEmployeeRegistrationRecovery, claimEmployeeRegistration, settleEmployeeRegistration } = await import("./index.ts");
  const { createHash, randomUUID } = await import("node:crypto");
  const records = new Map();
  const port = {
    read: async key => records.get(key) ?? null,
    write: async (key, value) => { records.set(key, value); },
    lock: async (_key, action) => action(),
    digest: async text => createHash("sha256").update(text).digest("hex"),
    randomUUID,
  };
  const raw = { displayName: "\uFEFFName\uFEFF", department: "Ops", jobTitle: "Role", startDate: "2026-11-20" };
  const old = { ...raw, displayName: "Name" };
  const initial = await openEmployeeRegistrationRecovery(port, "company", "actor-a");
  const fingerprint = await port.digest(JSON.stringify(Object.values(old)));
  const stored = JSON.stringify({ fingerprint, operationId: id(1) });
  records.set(initial.key, stored);
  const reopened = await openEmployeeRegistrationRecovery(port, "company", "actor-a");
  const replay = await claimEmployeeRegistration(port, reopened, raw);
  assert.equal(replay.status, "claimed");
  assert.equal(replay.replay, true);
  assert.deepEqual(replay.input, { ...old, operationId: id(1) });
  assert.equal(records.get(initial.key), stored);
  const settled = await settleEmployeeRegistration(port, replay.recovery, "confirmed", true);
  const fresh = await claimEmployeeRegistration(port, settled, raw);
  assert.equal(fresh.status, "claimed");
  assert.equal(fresh.replay, false);
  assert.equal(fresh.input.displayName, raw.displayName);
  assert.notEqual(fresh.input.operationId, id(1));
  assert.notEqual(fresh.recovery.attempt.fingerprint, fingerprint);
  const again = await claimEmployeeRegistration(port, fresh.recovery, raw);
  assert.deepEqual(again.input, fresh.input);
  assert.equal((await claimEmployeeRegistration(port, fresh.recovery, old)).status, "mismatch");
});


test("employee correction receipt is identical at direct and browser projection boundaries", async t => {
  const { changeMerchantEmployeeProfile, parseEmployeeProfileChangeReceipt, listMerchantEmployeeProfileChanges } = await import("./index.ts");
  const actor = "actor-a";
  const before = { displayName: "Employee", department: "Ops", jobTitle: "Coordinator" };
  const change = { expectedVersion: 1, profile: { ...before, jobTitle: "Supervisor" }, reason: "Correction" };
  const event = { employeeId: id(1), version: 2, changedByActorId: actor, recordedAt: "2026-12-01T12:00:00Z", reason: change.reason, before, after: change.profile };
  let body = event, calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push({ url: new URL(url), method: options.method, input: options.body && JSON.parse(options.body) });
    return json(body);
  });
  assert.deepEqual(await changeMerchantEmployeeProfile(owner, token, "store-a", id(1), actor, change), event);
  assert.equal(calls[0].url.pathname, "/v1/stores/store-a/employees/" + id(1));
  assert.equal(calls[0].method, "PATCH");
  assert.deepEqual(calls[0].input, change);
  assert.deepEqual(parseEmployeeProfileChangeReceipt(event, id(1), actor, change), event);
  for (const invalid of [
    { ...event, employeeId: id(2) }, { ...event, changedByActorId: "actor-b" }, { ...event, version: 3 },
    { ...event, reason: "Different" }, { ...event, after: { ...event.after, jobTitle: "Different" } }, { ...event, salary: 1 },
  ]) {
    body = invalid;
    assert.throws(() => parseEmployeeProfileChangeReceipt(invalid, id(1), actor, change), { code: "OPERATION_RESULT_UNKNOWN" });
    await rejects(() => changeMerchantEmployeeProfile(owner, token, "store-a", id(1), actor, change), 502, "OPERATION_RESULT_UNKNOWN");
  }
  body = { items: [event], nextBeforeVersion: null };
  assert.deepEqual(await listMerchantEmployeeProfileChanges(owner, token, "store-a", id(1)), body);
  assert.equal(calls.at(-1).url.pathname, "/v1/stores/store-a/employees/" + id(1) + "/profile-changes");
  body = { items: [event], nextBeforeVersion: null };
  await rejects(() => listMerchantEmployeeProfileChanges(owner, token, "store-a", id(1), 2), 502, "OWNER_RESPONSE_INVALID");
  assert.equal(calls.at(-1).url.search, "?beforeVersion=2");
});

for(const role of ["merchant","operator"]) test(role+" browser employee operations admit exact grants and retire replaced session families",async t=>{
  const identity="http://identity.bthwani.localhost:3211",dsh="http://dsh.bthwani.localhost:3212";
  const previous=Object.getOwnPropertyDescriptor(globalThis,"location");
  Object.defineProperty(globalThis,"location",{configurable:true,value:{origin:role==="merchant"?"http://merchant.bthwani.localhost:8082":"http://localhost:13000"}});
  t.after(()=>previous?Object.defineProperty(globalThis,"location",previous):Reflect.deleteProperty(globalThis,"location"));
  const actorId=role+"-a",store="store-a",familyId=id(101),successor=id(102);
  const session={actorId,role,familyId,sessionExpiresAt:new Date(Date.now()+60000).toISOString()};
  const sdk=createBrowserEmployees(identity,dsh,session,role==="merchant"?{kind:"merchant",storeId:store}:{kind:"company"});
  const signal=()=>new AbortController().signal;
  const grant=Buffer.alloc(68,7).toString("base64url");
  const record=employee(1);
  const registration={operationId:id(50),displayName:record.displayName,department:record.department,jobTitle:record.jobTitle,startDate:record.startDate};
  const audit={employeeId:record.id,registeredByActorId:actorId,recordedAt:"2026-12-06T00:00:00Z"};
  const before={displayName:record.displayName,department:record.department,jobTitle:record.jobTitle};
  const change={expectedVersion:1,profile:{...before,jobTitle:"Supervisor"},reason:"Correct title"};
  const event={employeeId:record.id,version:2,changedByActorId:actorId,recordedAt:audit.recordedAt,reason:change.reason,before,after:change.profile};
  const path=role==="merchant"?"/v1/stores/"+store+"/employees":"/v1/operators/employees";
  const op=name=>role==="merchant"?name:name.replace("Merchant","Company");
  const rows=[
    [op("listMerchantEmployees"),"GET",path+"?endState=NO_END_DATE",undefined,{items:[record],nextCursor:null},()=>sdk.list(signal(),undefined,"NO_END_DATE")],
    [op("listMerchantEmployees"),"GET",path+"?cursor="+id(0)+"&endState=NO_END_DATE",undefined,{items:[record],nextCursor:null},()=>sdk.list(signal(),id(0),"NO_END_DATE")],
    [op("getMerchantEmployee"),"GET",path+"/"+record.id,undefined,record,()=>sdk.detail(record.id,signal())],
    [op("getMerchantEmployeeRegistrationAudit"),"GET",path+"/"+record.id+"/registration-audit",undefined,audit,()=>sdk.audit(record.id,signal())],
    [op("registerMerchantEmployee"),"POST",path,registration,{id:record.id},()=>sdk.register(registration,signal())],
    [op("changeMerchantEmployeeProfile"),"PATCH",path+"/"+record.id,change,event,()=>sdk.correct(record.id,change,signal())],
    [op("listMerchantEmployeeProfileChanges"),"GET",path+"/"+record.id+"/profile-changes",undefined,{items:[event],nextBeforeVersion:null},()=>sdk.history(record.id,signal())],
    [op("listMerchantEmployeeProfileChanges"),"GET",path+"/"+record.id+"/profile-changes?beforeVersion=3",undefined,{items:[event],nextBeforeVersion:null},()=>sdk.history(record.id,signal(),3)],
  ];
  let row,current=familyId,mode="valid",sent=0;
  t.mock.method(globalThis,"fetch",async(url,init)=>{
    if(url===identity+"/v1/browser/sessions/current")return json({enabled:true,renewalRequired:false,session:{actorId,role,sessionExpiresAt:session.sessionExpiresAt},familyId:current});
    if(url===identity+"/v1/browser/sessions/owner-grant"){
      assert.equal(init.headers["X-Bthwani-Owner-Operation"],row[0]);
      assert.equal(init.headers["X-Session-Context"],role+":"+actorId+":"+familyId);
      return json({grant,expiresAt:new Date(Date.now()+15000).toISOString()});
    }
    assert.equal(url,dsh+row[2]);assert.equal(init.method,row[1]);
    assert.equal(init.credentials,"omit");assert.equal(init.headers.Authorization,"Bearer "+grant);
    assert.deepEqual(init.body===undefined?undefined:JSON.parse(init.body),row[3]);
    sent++;
    if(mode==="lost")throw Error("lost owner acknowledgement");
    if(mode==="replace")current=successor;
    return json(row[4]);
  });
  for (const invalid of ["../other", null, {}, 1]) assert.throws(()=>sdk.list(signal(),invalid),{code:"EMPLOYEE_QUERY_INVALID"});
  for (const invalid of ["OTHER", null, {}]) assert.throws(()=>sdk.list(signal(),undefined,invalid),{code:"EMPLOYEE_QUERY_INVALID"});
  for (const invalid of [1, 0, 2.5, "3", null, NaN, Infinity]) assert.throws(()=>sdk.history(record.id,signal(),invalid),{code:"EMPLOYEE_QUERY_INVALID"});
  assert.equal(sent,0);
  for(row of rows){
    const result=await row[5]();
    assert.deepEqual(result.value,row[0]===op("registerMerchantEmployee")?record.id:row[4]);
  }
  row=rows.find(entry=>entry[0]===op("registerMerchantEmployee"));mode="lost";
  await assert.rejects(row[5](),{code:"OPERATION_RESULT_UNKNOWN"});
  mode="replace";
  await assert.rejects(row[5](),{code:"OPERATION_RESULT_UNKNOWN"});
  const count=sent;
  await assert.rejects(row[5](),{code:"SESSION_CONTEXT_CHANGED"});
  assert.equal(sent,count);
});

test("employee admission captures exact own data before validating or dispatching", async t => {
  const { parseEmployeePage, parseEmployeeDetail, validEmployeeRegistration } = await import("./employees.ts");
  let evaluated = 0;
  const row = employee(1);
  const getter = Object.defineProperty({ ...row }, "displayName", { enumerable: true, get() { evaluated++; return row.displayName; } });
  for (const bad of [getter, Object.assign(Object.create({ version: 1 }), row), Object.defineProperty({...row}, "secret", {value: "hidden"}), {...row, [Symbol("private")]: true}]) {
    assert.throws(() => parseEmployeeDetail(bad, row.id), { code: "OWNER_RESPONSE_INVALID" });
    assert.throws(() => parseEmployeePage({items:[bad], nextCursor:null}), { code: "OWNER_RESPONSE_INVALID" });
  }
  assert.throws(() => parseEmployeePage({items:new Array(1), nextCursor:null}), {code:"OWNER_RESPONSE_INVALID"});
  const detached = parseEmployeeDetail(row,row.id);
  assert.notEqual(detached,row);
  const draft = {operationId:id(2),displayName:"Employee",department:"Operations",jobTitle:"Coordinator",startDate:"2026-11-20"};
  const network = t.mock.method(globalThis,"fetch",async()=>assert.fail("invalid registration reached owner"));
  for(const bad of [Object.defineProperty({...draft},"displayName",{enumerable:true,get(){evaluated++;return draft.displayName;}}),Object.assign(Object.create({}),draft),{...draft,[Symbol("private")]:true}]) {
    assert.equal(validEmployeeRegistration(bad),false);
    await rejects(()=>registerCompanyEmployee(owner,token,bad),400,"EMPLOYEE_REGISTRATION_INVALID");
  }
  assert.equal(evaluated,0);
  assert.equal(network.mock.callCount(),0);
});

test("employee recovery refuses unverified persistence and preserves the original generation", async () => {
  const dsh = await import("./index.ts");
  const { createHash } = await import("node:crypto");
  let raw = null, mode = "drop", writes = 0;
  const port = {
    read: async () => raw,
    write: async (_key, value) => {
      writes++;
      if (mode === "drop") return;
      raw = value;
      if (mode === "lost") throw new Error("lost acknowledgement");
    },
    lock: async (_key, action) => action(),
    digest: async value => createHash("sha256").update(value).digest("hex"),
    randomUUID: () => id(71),
  };
  const draft = { displayName: "Employee", department: "Ops", jobTitle: "Role", startDate: "2026-11-20" };
  const initial = await dsh.openEmployeeRegistrationRecovery(port, "company", "actor-a");
  await assert.rejects(dsh.claimEmployeeRegistration(port, initial, draft), /recovery/i);
  assert.equal(raw, null);
  mode = "lost";
  await assert.rejects(dsh.claimEmployeeRegistration(port, initial, draft), /lost acknowledgement/);
  const pending = raw;
  mode = "drop";
  const reopened = await dsh.openEmployeeRegistrationRecovery(port, "company", "actor-a");
  const replay = await dsh.claimEmployeeRegistration(port, reopened, draft);
  assert.equal(replay.status, "claimed");
  assert.equal(replay.input.operationId, id(71));
  assert.equal(writes, 2);
  await assert.rejects(dsh.settleEmployeeRegistration(port, replay.recovery, "confirmed", true), /recovery/i);
  assert.equal(raw, pending);
  mode = "save";
  const settled = await dsh.settleEmployeeRegistration(port, replay.recovery, "confirmed", true);
  assert.equal(settled.attempt.settled, true);
  assert.deepEqual(JSON.parse(raw), settled.attempt);
});

test("employee recovery rejects generation changes during claim and settlement", async () => {
  const dsh = await import("./index.ts");
  const { createHash } = await import("node:crypto");
  let raw = null, replacement = null, reads = 0, drift = false, writes = 0;
  const port = {
    read: async () => { const value = raw; if (drift && ++reads === 1) raw = replacement; return value; },
    write: async (_key, value) => { writes++; raw = value; },
    lock: async (_key, action) => action(),
    digest: async value => createHash("sha256").update(value).digest("hex"),
    randomUUID: () => id(72),
  };
  const draft = { displayName: "Employee", department: "Ops", jobTitle: "Role", startDate: "2026-11-20" };
  const initial = await dsh.openEmployeeRegistrationRecovery(port, "merchant", "actor-a");
  replacement = JSON.stringify({ fingerprint: await port.digest("other"), operationId: id(73) });
  drift = true;
  assert.equal((await dsh.claimEmployeeRegistration(port, initial, draft)).status, "changed");
  assert.equal(raw, replacement);
  assert.equal(writes, 0);
  drift = false; raw = null;
  const claim = await dsh.claimEmployeeRegistration(port, initial, draft);
  assert.equal(claim.status, "claimed");
  drift = true; reads = 0;
  await assert.rejects(dsh.settleEmployeeRegistration(port, claim.recovery, "confirmed", false), /changed/);
  assert.equal(raw, replacement);
  assert.equal(writes, 1);
});

test("employee recovery uses the original draft snapshot during legacy fingerprint matching", async () => {
  const dsh = await import("./index.ts");
  const { createHash } = await import("node:crypto");
  const hash = value => createHash("sha256").update(value).digest("hex");
  const draft = { displayName: "\uFEFFDifferent\uFEFF", department: "Ops", jobTitle: "Role", startDate: "2026-11-20" };
  const legacy = { ...draft, displayName: "Employee" };
  const raw = JSON.stringify({ fingerprint: hash(JSON.stringify(Object.values(legacy))), operationId: id(74) });
  let mutate = false;
  const port = {
    read: async () => raw,
    write: async () => assert.fail("legacy retry must not write"),
    lock: async (_key, action) => action(),
    digest: async value => { if (mutate) draft.displayName = "\uFEFFEmployee\uFEFF"; return hash(value); },
    randomUUID: () => assert.fail("legacy retry must not allocate"),
  };
  const recovery = await dsh.openEmployeeRegistrationRecovery(port, "company", "actor-a");
  mutate = true;
  assert.equal((await dsh.claimEmployeeRegistration(port, recovery, draft)).status, "mismatch");
});

test("employee recovery captures one immutable scope before hashing, locking or settling", async () => {
  const dsh = await import("./index.ts");
  const { createHash } = await import("node:crypto");
  const records = new Map();
  const effects = [];
  const port = {
    read: async key => { effects.push(["read", key]); return records.get(key) ?? null; },
    write: async (key, value) => { effects.push(["write", key]); records.set(key, value); },
    lock: async (key, action) => { effects.push(["lock", key]); return action(); },
    digest: async value => createHash("sha256").update(value).digest("hex"),
    randomUUID: () => id(75),
  };
  const draft = { displayName: "Employee", department: "Ops", jobTitle: "Role", startDate: "2026-11-20" };
  const a = await dsh.openEmployeeRegistrationRecovery(port, "merchant", "actor-a");
  const b = await dsh.openEmployeeRegistrationRecovery(port, "merchant", "actor-b");
  const first = await dsh.claimEmployeeRegistration(port, a, draft);
  await dsh.claimEmployeeRegistration(port, b, draft);
  assert.ok(Object.isFrozen(first) && Object.isFrozen(first.recovery) && Object.isFrozen(first.recovery.attempt) && Object.isFrozen(first.input));
  let reads = 0;
  const forged = { get key() { return ++reads === 1 ? a.key : b.key; }, attempt: first.recovery.attempt };
  effects.length = 0;
  await assert.rejects(dsh.settleEmployeeRegistration(port, forged, "confirmed", false), /recovery scope/);
  await assert.rejects(dsh.claimEmployeeRegistration(port, forged, draft), /recovery scope/);
  assert.equal(reads, 0);
  assert.deepEqual(effects, []);
  const invalidDraft = { ...draft, get displayName() { reads++; return draft.displayName; } };
  assert.equal((await dsh.claimEmployeeRegistration(port, first.recovery, invalidDraft)).status, "invalid");
  assert.equal(reads, 0);
  assert.deepEqual(effects, []);
  const mutable = { key: a.key, attempt: { ...first.recovery.attempt } };
  const switchingPort = { ...port, lock: async (key, action) => { mutable.key = b.key; mutable.attempt.operationId = id(76); return port.lock(key, action); } };
  const settled = await dsh.settleEmployeeRegistration(switchingPort, mutable, "confirmed", false);
  assert.equal(settled.key, a.key);
  assert.equal(JSON.parse(records.get(a.key)).settled, true);
  assert.equal(JSON.parse(records.get(b.key)).settled, undefined);
  assert.ok(effects.every(([, key]) => key === a.key));
});

test("joined employee detail retains the earliest settled lifetime and refuses an elapsed first receipt", async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin: "http://merchant.bthwani.localhost:8082" } });
  t.after(() => previous ? Object.defineProperty(globalThis, "location", previous) : Reflect.deleteProperty(globalThis, "location"));
  const identity = "http://identity.bthwani.localhost:3211", dsh = "http://dsh.bthwani.localhost:3212";
  const start = Date.parse("2026-12-06T12:00:00Z");
  let mono = 0;
  t.mock.timers.enable({ apis: ["Date"], now: start });
  t.mock.method(performance, "now", () => mono);
  const actorId = "merchant-a", familyId = id(101), storeId = "store-a";
  const record = employee(1);
  const audit = { employeeId: record.id, registeredByActorId: actorId, recordedAt: "2026-12-06T00:00:00Z" };
  const session = { actorId, role: "merchant", familyId, sessionExpiresAt: new Date(start + 60000).toISOString() };
  const grant = Buffer.alloc(68, 7).toString("base64url");
  const path = dsh + "/v1/stores/" + storeId + "/employees/" + record.id;
  let phase = "initial", advance = false;
  const ownerCalls = [], checks = [];
  t.mock.method(globalThis, "fetch", async (raw, init) => {
    const url = String(raw);
    if (url === identity + "/v1/browser/sessions/current") {
      const expiresAt = phase === "first-settlement" ? new Date(start + 2000).toISOString() : session.sessionExpiresAt;
      if (phase === "first-settlement") phase = "audit-admission";
      return json({ enabled: true, renewalRequired: false, session: { actorId, role: "merchant", sessionExpiresAt: expiresAt }, familyId });
    }
    if (url === identity + "/v1/browser/sessions/owner-grant") return json({ grant, expiresAt: new Date(start + 15000).toISOString() });
    assert.equal(init.headers.Authorization, "Bearer " + grant);
    ownerCalls.push(url);
    if (url === path) { phase = "first-settlement"; return json(record); }
    assert.equal(url, path + "/registration-audit");
    phase = "audit-settlement";
    if (advance) mono = 2001;
    return json(audit);
  });
  const sdk = createBrowserEmployees(identity, dsh, session, { kind: "merchant", storeId });
  const signal = () => new AbortController().signal;
  const current = expiresAt => checks.push(expiresAt);
  assert.deepEqual(await sdk.detailWithAudit(record.id, signal(), current), { value: { employee: record, audit }, expiresAt: start + 2000 });
  assert.deepEqual(checks, [undefined, start + 2000, start + 2000]);
  phase = "initial";
  advance = true;
  await assert.rejects(sdk.detailWithAudit(record.id, signal(), current), { code: "OWNER_RESPONSE_STALE" });
  assert.deepEqual(ownerCalls, [path, path + "/registration-audit", path, path + "/registration-audit"]);
});

test("employee recovery admits every visit only after final locked generation readback", async () => {
  const dsh = await import("./index.ts");
  const { createHash } = await import("node:crypto");
  const successor = JSON.stringify({ fingerprint: "b".repeat(64), operationId: id(79) });
  let raw = null, held = false, reads = 0, driftAt = 0, writes = 0;
  const port = {
    read: async () => {
      assert.ok(held, "every observation belongs to the native lock");
      const observed = raw;
      if (++reads === driftAt) raw = successor;
      return observed;
    },
    write: async (_key, value) => { assert.ok(held); writes++; raw = value; },
    lock: async (_key, action) => {
      assert.equal(held, false);
      held = true;
      try { return await action(); } finally { held = false; }
    },
    digest: async value => createHash("sha256").update(value).digest("hex"),
    randomUUID: () => id(78),
  };
  const draft = { displayName: "Employee", department: "Ops", jobTitle: "Role", startDate: "2026-11-20" };
  // The first observation is superseded before the visit can publish it.
  driftAt = 1;
  await assert.rejects(dsh.openEmployeeRegistrationRecovery(port, "company", "actor-a"), /generation changed/);
  assert.equal(raw, successor);
  raw = null; reads = 0; driftAt = 0;
  const initial = await dsh.openEmployeeRegistrationRecovery(port, "company", "actor-a");
  reads = 0; driftAt = 3; // write acknowledgement returns original, then successor wins
  assert.deepEqual(await dsh.claimEmployeeRegistration(port, initial, draft), { status: "changed" });
  assert.equal(raw, successor);
  assert.equal(writes, 1);
  raw = null; reads = 0; driftAt = 0;
  const fresh = await dsh.openEmployeeRegistrationRecovery(port, "company", "actor-a");
  const claimed = await dsh.claimEmployeeRegistration(port, fresh, draft);
  assert.equal(claimed.status, "claimed");
  const retained = raw;
  // Denial, unknown, conflict and an invalid replay retain the generation,
  // but cannot publish a different one or overwrite the successor.
  for (const [outcome, replay] of [["denied", false], ["unknown", false], ["conflict", false], ["invalid", true]]) {
    raw = retained; reads = 0; driftAt = 0;
    const beforeWrites = writes;
    assert.deepEqual(await dsh.settleEmployeeRegistration(port, claimed.recovery, outcome, replay), claimed.recovery);
    assert.equal(writes, beforeWrites);
    raw = successor;
    await assert.rejects(dsh.settleEmployeeRegistration(port, claimed.recovery, outcome, replay), /changed/);
    assert.equal(raw, successor);
    raw = retained; reads = 0; driftAt = 2;
    await assert.rejects(dsh.settleEmployeeRegistration(port, claimed.recovery, outcome, replay), /generation changed/);
    assert.equal(raw, successor);
    assert.equal(writes, beforeWrites);
  }
  raw = retained;
  reads = 0; driftAt = 2; // replay confirmation returns original, then successor wins
  assert.deepEqual(await dsh.claimEmployeeRegistration(port, claimed.recovery, draft), { status: "changed" });
  assert.equal(raw, successor);
  raw = retained; reads = 0; driftAt = 3;
  await assert.rejects(dsh.settleEmployeeRegistration(port, claimed.recovery, "confirmed", false), /generation changed/);
  assert.equal(raw, successor);
  raw = retained; reads = 0; driftAt = 0;
  const settled = await dsh.settleEmployeeRegistration(port, claimed.recovery, "confirmed", false);
  assert.equal(settled.attempt.settled, true);
  reads = 0; driftAt = 2;
  await assert.rejects(dsh.settleEmployeeRegistration(port, claimed.recovery, "confirmed", true), /generation changed/);
  assert.equal(raw, successor);
  assert.equal(held, false);
});

test("employee recovery withdraws retired observations and claims without releasing the original native writer", async () => {
  const { openEmployeeRegistrationRecovery, claimEmployeeRegistration } = await import("./index.ts");
  const { withNativeRecoveryLock } = await import("@bthwani/recovery-lock");
  const { createHash, randomUUID } = await import("node:crypto");
  const draft = { displayName: "Employee", department: "Operations", jobTitle: "Coordinator", startDate: "2026-11-20" };
  for (const platform of ["android", "ios"]) {
    const records = new Map();
    let reads = 0;
    const port = {
      read: async key => { reads++; return records.get(key) ?? null; },
      write: async (key, value) => { records.set(key, value); },
      lock: (key, action, signal) => withNativeRecoveryLock(platform, key, signal, action),
      digest: async text => createHash("sha256").update(text).digest("hex"),
      randomUUID,
    };
    const recovery = await openEmployeeRegistrationRecovery(port, "merchant", "actor-" + platform);
    const baseline = reads;
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const writer = withNativeRecoveryLock(platform, recovery.key, undefined, async () => {
      entered.resolve();
      await release.promise;
    });
    await entered.promise;
    const controller = new AbortController();
    const observed = openEmployeeRegistrationRecovery(port, "merchant", "actor-" + platform, controller.signal);
    const claimed = claimEmployeeRegistration(port, recovery, draft, controller.signal);
    const outcome = Promise.all([observed, claimed].map(p => p.then(() => "accepted", error => error.name)));
    let successorRan = false;
    try {
      await new Promise(resolve => setImmediate(resolve));
      controller.abort();
      const early = await Promise.race([outcome, new Promise(resolve => setImmediate(() => resolve("pending")))]);
      assert.deepEqual(early, ["AbortError", "AbortError"]);
      assert.equal(reads, baseline);
      assert.equal(records.size, 0);
    } finally {
      const successor = withNativeRecoveryLock(platform, recovery.key, undefined, async () => { successorRan = true; });
      try { assert.equal(successorRan, false); }
      finally { release.resolve(); await Promise.all([writer, outcome, successor]); }
    }
    assert.equal(successorRan, true);
    assert.equal((await claimEmployeeRegistration(port, recovery, draft)).status, "claimed");
  }
});

test("employee recovery admits no observation or claim after lock release cancellation, but preserves the durable attempt for replay", async () => {
  const { openEmployeeRegistrationRecovery, claimEmployeeRegistration, settleEmployeeRegistration } = await import("./index.ts");
  const { withNativeRecoveryLock } = await import("@bthwani/recovery-lock");
  const { createHash, randomUUID } = await import("node:crypto");
  const draft = { displayName: "Employee", department: "Operations", jobTitle: "Coordinator", startDate: "2026-11-20" };
  for (const employer of ["merchant", "company"]) {
    const records = new Map();
    let cancelOnRelease;
    const port = {
      read: async key => records.get(key) ?? null,
      write: async (key, value) => { records.set(key, value); },
      lock: async (key, action, signal) => {
        const result = await withNativeRecoveryLock("android", key, signal, action);
        cancelOnRelease?.abort();
        return result;
      },
      digest: async text => createHash("sha256").update(text).digest("hex"),
      randomUUID,
    };
    const initial = await openEmployeeRegistrationRecovery(port, employer, "actor-a");
    cancelOnRelease = new AbortController();
    await assert.rejects(claimEmployeeRegistration(port, initial, draft, cancelOnRelease.signal), { name: "AbortError" });
    const original = records.get(initial.key);
    assert.ok(original);
    cancelOnRelease = new AbortController();
    await assert.rejects(openEmployeeRegistrationRecovery(port, employer, "actor-a", cancelOnRelease.signal), { name: "AbortError" });
    cancelOnRelease = undefined;
    const reopened = await openEmployeeRegistrationRecovery(port, employer, "actor-a");
    const replay = await claimEmployeeRegistration(port, reopened, draft);
    assert.equal(replay.replay, true);
    assert.equal(replay.input.operationId, JSON.parse(original).operationId);
    assert.equal(records.get(initial.key), original);
    const settled = await settleEmployeeRegistration(port, replay.recovery, "confirmed", true);
    assert.equal(settled.attempt.settled, true);
  }
});
