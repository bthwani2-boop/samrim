import assert from "node:assert/strict";
import { test } from "node:test";
import { eventually, navigate, principal, withOperatorBrowser } from "./operator-browser-fixture.mjs";

test("Captain review renders only owner-admitted operations and versioned mutations in Chromium", { timeout: 180000 }, async () => {
  await withOperatorBrowser(async ui => {
    const actor = principal(), captain = "captain-synthetic";
    const standingPath = "/v1/operators/captains/" + captain + "/standing";
    const registrationPath = "/v1/operators/captain-interest";
    let standing = { actorId: captain, status: "PENDING", version: 1 }, corrupt = false, unknown = false, conflict = false, corruptInterest = false;
    const history = new Map();
    const interest = { id: 13, name: "Synthetic Captain Interest", phone: "771234567", city: "Sanaa",
      district: "Synthetic District", vehicleType: "MOTORCYCLE", plateRegistered: true, phoneType: "SMART",
      experienced: false, contacted: false, createdAt: "2026-11-23T00:00:00Z" };
    const unicodeInterest = { ...interest, id: 12, name: "Synthetic Unicode Candidate", city: "\ud83d\ude00".repeat(80) };
    ui.onDsh(async (event, send) => {
      if (event.path === standingPath && event.method === "GET") {
        assert.equal(event.operation, "getOperatorCaptainStanding");
        await send(corrupt ? { ...standing, privateReason: "SECRET-PRIVATE" } : standing); return true;
      }
      if (event.path === standingPath && event.method === "PATCH") {
        assert.equal(event.operation, "changeCaptainStandingByAuthorizedOperator");
        const change = event.body;
        assert.deepEqual(Object.keys(change).sort(), ["expectedVersion","operationId","reason","status"]);
        assert.equal(typeof change.operationId, "string");
        const prior = history.get(change.operationId);
        if (prior) { assert.deepEqual(change, prior.change); await send(prior.receipt); return true; }
        if (conflict || change.expectedVersion !== standing.version) { await send({ error: "CAPTAIN_STANDING_VERSION_CONFLICT" }, 409); return true; }
        standing = { actorId: captain, status: change.status, version: standing.version + 1 };
        history.set(change.operationId, { change, receipt: standing });
        if (unknown) { unknown = false; await send({ error: "OPERATION_RESULT_UNKNOWN" }, 503); }
        else await send(standing);
        return true;
      }
      if (event.path === registrationPath && event.method === "GET") {
        assert.equal(event.operation, "listOperatorCaptainInterest");
        const q = event.query, before = Number(q.before ?? Number.MAX_SAFE_INTEGER);
        const rows = [interest, unicodeInterest].filter(row => row.id < before &&
          (!q.city || q.city === row.city) && (!q.vehicle || q.vehicle === row.vehicleType) &&
          (!Object.hasOwn(q,"contacted") || q.contacted === String(row.contacted)));
        await send({ items: rows, ...(corruptInterest ? { nextCursor: "13" } : {}) }); return true;
      }
      return false;
    });
    let page = await ui.page();
    const reads = () => ui.events.filter(e => e.owner === "dsh");
    const writes = () => reads().filter(e => e.method === "PATCH");
    let reason = page.locator("textarea");
    const confirm = async text => {
      await reason.fill(text);
      await page.getByRole("button", { name: "\u062a\u0637\u0628\u064a\u0642 \u0627\u0644\u0642\u0631\u0627\u0631", exact: true }).click();
      await page.getByRole("button", { name: "\u062a\u0623\u0643\u064a\u062f", exact: true }).click();
    };
    await navigate(page, "/captains/" + captain);
    await page.locator("#workspace-denied-title").waitFor();
    assert.equal(reads().length, 0);
    ui.setSession(actor, ["catalog"]);
    await navigate(page, "/captains/" + captain);
    await page.locator("#workspace-denied-title").waitFor();
    assert.equal(reads().length, 0);
    ui.setSession(actor, ["operations"]);
    await navigate(page, "/captains/" + captain);
    await page.locator("#captain-detail-heading").waitFor();
    await reason.waitFor();
    await confirm("Synthetic document review");
    await eventually(() => history.size === 1 && writes().length === 1, "approval did not dispatch exactly once");
    assert.equal(standing.status, "APPROVED");
    assert.equal(standing.version, 2);
    await eventually(() => reads().filter(e => e.path === standingPath && e.method === "GET").length >= 2, "owner readback missing");
    await reason.waitFor();
    unknown = true;
    await confirm("Synthetic safety hold");
    await eventually(() => history.size === 2, "unknown outcome fixture did not commit");
    await page.getByRole("alert").filter({ hasText: /OPERATION_RESULT_UNKNOWN|\u063a\u064a\u0631 \u0645\u0624\u0643\u062f/ }).first().waitFor();
    assert.equal(standing.status, "SUSPENDED");
    assert.equal(writes().length, 2);
    await reason.waitFor({ state: "hidden" });
    // A new document must recover the original operation, not allocate a replacement.
    await navigate(page, "/captains/" + captain);
    const replay = page.getByTestId("captain-standing-replay");
    await replay.waitFor();
    assert.equal(await reason.count(), 0);
    await replay.click();
    await eventually(() => writes().length === 3, "original command replay missing");
    assert.deepEqual(writes()[2].body, writes()[1].body);
    assert.equal(history.size, 2);
    await reason.waitFor();
    conflict = true;
    await confirm("Synthetic stale version");
    await eventually(() => writes().length === 4, "conflict case not dispatched");
    await reason.waitFor({ state: "hidden" });
    assert.equal(standing.version, 3);
    assert.equal(history.size, 2);
    conflict = false;
    corrupt = true;
    await navigate(page, "/captains/" + captain);
    await page.getByRole("alert").first().waitFor();
    assert.equal(await page.getByText("SECRET-PRIVATE").count(), 0);
    assert.equal(await reason.count(), 0);
    corrupt = false;
    await navigate(page, "/captains/registrations?city=Sanaa&vehicle=MOTORCYCLE&contacted=false");
    await page.getByText(interest.name, { exact: true }).waitFor();
    assert.deepEqual(reads().filter(e => e.path === registrationPath).at(-1).query, { limit:"20", city:"Sanaa", vehicle:"MOTORCYCLE", contacted:"false" });
    await navigate(page, "/captains/registrations?before=13&city=" + encodeURIComponent(unicodeInterest.city));
    await page.getByText(unicodeInterest.name, { exact: true }).waitFor();
    assert.deepEqual(reads().filter(e => e.path === registrationPath).at(-1).query, { limit:"20", before:"13", city:unicodeInterest.city });
    corruptInterest = true;
    await navigate(page, "/captains/registrations?city=Sanaa");
    await page.getByRole("alert").first().waitFor();
    assert.equal(await page.getByText(interest.name, { exact: true }).count(), 0);
    corruptInterest = false;
    // Retire the previous valid route before measuring invalid-selector dispatch.
    await page.close();
    page = await ui.page();
    reason = page.locator("textarea");
    const count = reads().length;
    for (const query of ["?before=0", "?before=1&before=2", "?actorId=forged", "?contacted=1", "?city=" + encodeURIComponent("\ud83d\ude00".repeat(81))]) {
      await navigate(page, "/captains/registrations" + query);
      await page.getByRole("alert").first().waitFor();
      assert.equal(await page.getByText(interest.name, { exact: true }).count(), 0);
    }
    assert.deepEqual(reads().slice(count).map(e=>({path:e.path,query:e.query,method:e.method})),[]);
    ui.setSession(actor, ["catalog"]);
    await navigate(page, "/captains/registrations");
    await page.locator("#workspace-denied-title").waitFor();
    assert.deepEqual(reads().slice(count).map(e=>({path:e.path,query:e.query,method:e.method})),[]);
    ui.setSession(actor, ["operations"]);
    await navigate(page, "/captains/" + captain);
    await reason.waitFor();
    const previous = writes().length;
    ui.setSession(principal("operator-replacement", "12345678-1234-4234-8234-123456789abd"), ["operations"]);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.locator("#captain-detail-heading").waitFor({ state:"hidden" });
    assert.equal(writes().length, previous);
    ui.online(false);
    await navigate(page, "/captains/" + captain);
    await page.locator("#workspace-denied-title").waitFor();
    assert.equal(writes().length, previous);
  });
});
