import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { attr, bodyText, child, elements, htmlElement, parseDocument } from "../../tools/dev/ssr-document.mjs";
import { freePort, operatorInvocation, withOperatorHost } from "../../tools/dev/verify-operator-http.mjs";

const token = Buffer.alloc(32, 7).toString("base64url");
const actor = "operator-synthetic-hr";
const auditActor = "synthetic-registrar";
const directory = "/v1/operators/employees";
const employeeId = index => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
const records = Array.from({ length: 31 }, (_, index) => ({
  id: employeeId(index + 1), displayName: `Synthetic HR employee ${String(index + 1).padStart(2, "0")}`,
  department: "Synthetic HR department", jobTitle: "Synthetic HR job", startDate: "2026-01-01", endDate: null,
}));
const ended = { ...records[0], id: employeeId(32), displayName: "Synthetic ended employee", endDate: "2026-02-01" };
const audit = { employeeId: records[0].id, registeredByActorId: auditActor, recordedAt: "2026-01-01T12:00:00Z" };

test("production Operator HR documents preserve scope, paging and final authorized detail read", { timeout: 90000 }, async t => {
  const { app, nextCli, mode, env } = operatorInvocation([]);
  const expiry = new Date(Date.now() + 15 * 60000).toISOString();
  let allowed = true;
  let listStatus = 200;
  let auditStatus = 200;
  let detailStatus = 200;
  let malformedPage = false;
  const calls = [];
  const owner = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    response.setHeader("Content-Type", "application/json");
    response.setHeader("Cache-Control", "no-store");
    const send = (status, data) => { response.writeHead(status); response.end(JSON.stringify(data)); };
    if (url.pathname.startsWith(directory)) {
      calls.push({ method: request.method, path: url.pathname, query: Object.fromEntries(url.searchParams) });
    }
    if (request.headers.authorization !== `Bearer ${token}`) return send(401, { error: "UNAUTHORIZED" });
    if (url.pathname === "/v1/sessions/current") return send(200, { actorId: actor, role: "operator", sessionExpiresAt: expiry });
    if (url.pathname.startsWith("/v1/operators/me/permissions/")) {
      return allowed && url.pathname.endsWith("/hr")
        ? send(200, { actorId: actor, permission: "hr" }) : send(403, { error: "FORBIDDEN" });
    }
    if (request.method !== "GET") return send(405, { error: "METHOD_NOT_ALLOWED" });
    if (url.pathname === directory) {
      if (listStatus !== 200) return send(listStatus, { error: listStatus === 403 ? "FORBIDDEN" : "OWNER_UNAVAILABLE" });
      const selected = url.searchParams.get("endState") === "HAS_END_DATE" ? [ended]
        : url.searchParams.get("endState") === "NO_END_DATE" ? records : [...records, ended];
      const remaining = selected.filter(item => item.id > (url.searchParams.get("cursor") ?? ""));
      const items = remaining.slice(0, 30);
      if (malformedPage) return send(200, { items: [ended], nextCursor: null });
      return send(200, { items, nextCursor: remaining.length > 30 ? items.at(-1).id : null });
    }
    if (url.pathname === `${directory}/${records[0].id}/registration-audit`) {
      return auditStatus === 200 ? send(200, audit)
        : send(auditStatus, { error: auditStatus === 404 ? "EMPLOYEE_NOT_FOUND" : "FORBIDDEN" });
    }
    if (url.pathname === `${directory}/${records[0].id}`) {
      return detailStatus === 200 ? send(200, records[0])
        : send(detailStatus, { error: detailStatus === 404 ? "EMPLOYEE_NOT_FOUND" : "FORBIDDEN" });
    }
    return send(404, { error: "NOT_FOUND" });
  });
  await new Promise((resolve, reject) => {
    owner.once("error", reject);
    owner.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise((resolve, reject) => {
    owner.close(error => error ? reject(error) : resolve());
    owner.closeAllConnections();
  }));
  const port = await freePort();
  const base = `http://localhost:${port}`;
  const origin = `http://127.0.0.1:${owner.address().port}`;
  const path = "/hr/employees";
  async function document(route, authorized = true) {
    const response = await fetch(base + route, {
      headers: authorized ? { cookie: `bthwani_operator_session=${token}` } : {},
      cache: "no-store", signal: AbortSignal.timeout(10000),
    });
    assert.equal(response.status, 200, route);
    assert.match(response.headers.get("cache-control") ?? "", /no-store/);
    const html = await response.text();
    const body = child(child(parseDocument(html), "html"), "body");
    assert.ok(body, route);
    return { html, text: bodyText(body), nodes: [...elements(body)] };
  }
  const link = (doc, href) => doc.nodes.find(node => htmlElement(node, "a") && attr(node, "href") === href);
  const form = doc => doc.nodes.some(node => htmlElement(node, "form") && attr(node, "aria-labelledby") === "employee-registration-heading");
  function noPrivate(doc) {
    assert.doesNotMatch(doc.html, /Synthetic HR employee|Synthetic HR department|Synthetic ended employee|synthetic-registrar/);
    assert.equal(form(doc), false);
  }
  function requestPaths(expected) {
    assert.deepEqual(calls.splice(0), expected.map(item => ({ method: "GET", ...item })));
  }
  const read = (route, query = {}) => ({ path: route, query });
  const detail = `${directory}/${records[0].id}`;
  const event = `${detail}/registration-audit`;
  await withOperatorHost(process.execPath, [nextCli, mode, "-H", "127.0.0.1", "-p", String(port)], {
    cwd: app, env: { ...env, BTHWANI_ISOLATED_TEST_MODE: "true", OPERATOR_ENABLE_ISOLATED_PASSKEY_BFF: "true",
      OPERATOR_PASSKEY_BROWSER_ORIGIN: base, OPERATOR_PASSKEY_IDENTITY_ORIGIN: origin, OPERATOR_POLICY_DSH_ORIGIN: origin },
  }, `http://127.0.0.1:${port}`, async () => {
    await t.test("guest and revoked HR grant never call DSH or serialize private records", async () => {
      noPrivate(await document(path, false));
      allowed = false;
      noPrivate(await document(path));
      noPrivate(await document(`${path}/${records[0].id}`));
      requestPaths([]);
      allowed = true;
    });
    await t.test("owner filter and exclusive continuation preserve selection; filter links reset cursor", async () => {
      const first = await document(`${path}?endState=NO_END_DATE`);
      assert.match(first.text, /Synthetic HR employee 01/);
      assert.match(first.text, /Synthetic HR employee 30/);
      assert.doesNotMatch(first.html, /Synthetic HR employee 31|Synthetic ended employee/);
      assert.equal(form(first), true);
      assert.equal(attr(link(first, `${path}?endState=NO_END_DATE`), "aria-current"), "page");
      const next = `${path}?cursor=${employeeId(30)}&endState=NO_END_DATE`;
      assert.ok(link(first, next));
      const second = await document(next);
      assert.match(second.text, /Synthetic HR employee 31/);
      assert.doesNotMatch(second.html, /Synthetic HR employee 30|Synthetic ended employee/);
      assert.equal(form(second), false);
      assert.ok(link(second, `${path}?endState=NO_END_DATE`));
      assert.ok(link(second, `${path}?endState=HAS_END_DATE`));
      const endedPage = await document(`${path}?endState=HAS_END_DATE`);
      assert.match(endedPage.text, /Synthetic ended employee/);
      assert.doesNotMatch(endedPage.html, /Synthetic HR employee/);
      requestPaths([read(directory, { endState: "NO_END_DATE" }), read(directory, { cursor: employeeId(30), endState: "NO_END_DATE" }), read(directory, { endState: "HAS_END_DATE" })]);
    });
    await t.test("invalid selectors never dispatch; inconsistent owner projection never renders", async () => {
      for (const query of ["?cursor=bad", "?endState=", "?endState=ACTIVE", "?endState=NO_END_DATE&endState=HAS_END_DATE", "?unrecognized=1"]) {
        noPrivate(await document(path + query));
      }
      requestPaths([]);
      malformedPage = true;
      noPrivate(await document(`${path}?endState=NO_END_DATE`));
      malformedPage = false;
      requestPaths([read(directory, { endState: "NO_END_DATE" })]);
    });
    await t.test("continuation outage offers filtered first page but denial does not expose actions", async () => {
      const route = `${path}?cursor=${employeeId(30)}&endState=NO_END_DATE`;
      listStatus = 503;
      const outage = await document(route);
      noPrivate(outage);
      assert.ok(link(outage, `${path}?endState=NO_END_DATE`));
      noPrivate(await document(path));
      listStatus = 403;
      const denied = await document(route);
      noPrivate(denied);
      assert.equal(link(denied, `${path}?endState=NO_END_DATE`), undefined);
      listStatus = 200;
      requestPaths([read(directory, { cursor: employeeId(30), endState: "NO_END_DATE" }), read(directory), read(directory, { cursor: employeeId(30), endState: "NO_END_DATE" })]);
    });
    await t.test("audit is read first, then employee; final denial hides both serialized records", async () => {
      const route = `${path}/${records[0].id}`;
      const confirmed = await document(route);
      assert.match(confirmed.text, /Synthetic HR employee 01/);
      assert.match(confirmed.text, /synthetic-registrar/);
      requestPaths([read(event), read(detail)]);
      detailStatus = 403;
      noPrivate(await document(route));
      requestPaths([read(event), read(detail)]);
      detailStatus = 200;
      auditStatus = 403;
      noPrivate(await document(route));
      requestPaths([read(event)]);
      auditStatus = 404;
      const noAudit = await document(route);
      assert.match(noAudit.text, /Synthetic HR employee 01/);
      assert.doesNotMatch(noAudit.html, /synthetic-registrar/);
      requestPaths([read(event), read(detail)]);
      auditStatus = 200;
      noPrivate(await document(`${path}/invalid`));
      requestPaths([]);
    });
  });
});
