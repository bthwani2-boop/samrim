import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { bindRouteFocus } from "@bthwani/device-readiness/route-foreground";
import { createCaptainInterestForm } from "./captain-interest-form.ts";

const origin = "https://dsh.example.invalid";
const receipt = (body, status) => new Response(JSON.stringify(body), {
  status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
});
function filled(base = origin) {
  const owner = createCaptainInterestForm(base);
  const visit = owner.focus(true);
  const form = { ...owner, owner, visit,
    setField: (key, value) => owner.setField(owner.getSnapshot().interaction, key, value),
    submit: () => owner.submit(owner.getSnapshot()),
  };
  form.setField("name", "  اسم تجريبي  ");
  form.setField("phone", " +٩٦٧۷۷۱۲۳۴۵۶۷ ");
  form.setField("city", "صنعاء");
  form.setField("district", "حي تجريبي");
  form.setField("plate", false);
  return form;
}

test("draft uses the owner scalar and byte domain without rewriting typed facts", () => {
  const form = filled();
  assert.equal(form.getSnapshot().canSubmit, true);
  assert.equal(form.getSnapshot().draft.phone, " +٩٦٧۷۷۱۲۳۴۵۶۷ ");
  form.setField("name", "😀".repeat(100));
  assert.equal(form.getSnapshot().canSubmit, true);
  form.setField("name", "😀".repeat(101));
  assert.equal(form.getSnapshot().canSubmit, false);
  for (const name of ["\ufeffاسم تجريبي", "اسم تجريبي\n", "اسم\ud800 تجريبي"]) {
    form.setField("name", name);
    assert.equal(form.getSnapshot().canSubmit, false);
  }
  form.setField("name", "اسم تجريبي");
  form.setField("vehicle", "BICYCLE");
  assert.equal(form.getSnapshot().draft.plate, null);
  assert.equal(form.getSnapshot().canSubmit, true);
  form.setField("vehicle", "ELECTRIC");
  assert.equal(form.getSnapshot().canSubmit, false);
  form.setField("plate", true);
  form.setField("experienced", true);
  form.setField("details", "خبرة");
  form.setField("experienced", false);
  assert.equal(form.getSnapshot().draft.details, "");
  assert.equal(form.getSnapshot().canSubmit, true);
  assert.equal(filled("").getSnapshot().canSubmit, false);
});

test("one synchronous submit owns the latest immutable draft and receipt", async t => {
  const form = filled();
  let resolve;
  const pending = new Promise(done => { resolve = done; });
  const network = t.mock.method(globalThis, "fetch", async (_url, init) => {
    assert.deepEqual(JSON.parse(init.body), {
      name: "اسم تجريبي", phone: "+967771234567", city: "صنعاء",
      district: "حي تجريبي", vehicleType: "MOTORCYCLE", plateRegistered: false,
      phoneType: "SMART", experienced: false,
    });
    return pending;
  });
  let updates = 0;
  const unsubscribe = form.subscribe(() => { updates++; });
  const before = form.getSnapshot();
  const first = form.submit();
  assert.equal(form.getSnapshot().kind, "pending");
  assert.equal(form.getSnapshot().canSubmit, false);
  form.setField("name", "اسم آخر");
  await form.submit();
  assert.equal(network.mock.callCount(), 1);
  assert.equal(form.getSnapshot().draft.name, before.draft.name);
  resolve(receipt({ received: true }, 202));
  await first;
  assert.equal(form.getSnapshot().kind, "received");
  assert.equal(form.getSnapshot().draft.phone, "");
  await form.submit();
  assert.equal(network.mock.callCount(), 1);
  assert.equal(updates, 2);
  unsubscribe();
  assert.equal(form.getServerSnapshot().kind, "editing");
  assert.ok(Object.isFrozen(form.getSnapshot()));
});

test("only contract-confirmed validation or rate limiting permits retry", async t => {
  for (const [status, body, kind] of [
    [400, { error: "INVALID_REQUEST" }, "invalid"],
    [429, { error: "RATE_LIMITED" }, "rate-limited"],
  ]) {
    const form = filled();
    const network = t.mock.method(globalThis, "fetch", async () => receipt(body, status));
    await form.submit();
    assert.equal(form.getSnapshot().kind, "editing");
    assert.equal(form.getSnapshot().message, kind);
    assert.equal(form.getSnapshot().draft.phone, " +٩٦٧۷۷۱۲۳۴۵۶۷ ");
    assert.equal(form.getSnapshot().canSubmit, true);
    network.mock.restore();
    const next = t.mock.method(globalThis, "fetch", async () => receipt({ received: true }, 202));
    await form.submit();
    assert.equal(form.getSnapshot().kind, "received");
    next.mock.restore();
  }
});

test("uncertain transport or invalid receipt is terminal for the current visit", async t => {
  for (const response of [
    () => receipt({}, 400),
    () => receipt({ error: "RATE_LIMITED" }, 400),
    () => receipt({ received: false }, 202),
    () => receipt({}, 503),
    () => { throw Error("synthetic connection lost"); },
  ]) {
    const form = filled();
    const network = t.mock.method(globalThis, "fetch", async () => response());
    await form.submit();
    assert.equal(form.getSnapshot().kind, "unknown");
    assert.equal(form.getSnapshot().canSubmit, false);
    assert.equal(form.getSnapshot().draft.phone, "");
    await form.submit();
    assert.equal(network.mock.callCount(), 1);
    network.mock.restore();
  }
});

test("cancel invalidates a late receipt and permits only a new visit", async t => {
  const form = filled();
  let resolve;
  const pending = new Promise(done => { resolve = done; });
  let signal;
  const network = t.mock.method(globalThis, "fetch", async (_url, init) => {
    signal = init.signal;
    return pending;
  });
  const first = form.submit();
  form.visit.dispose();
  assert.equal(signal.aborted, true);
  assert.equal(form.getSnapshot().kind, "unknown");
  resolve(receipt({ received: true }, 202));
  await first;
  assert.equal(form.getSnapshot().kind, "unknown");
  await form.submit();
  assert.equal(network.mock.callCount(), 1);
  assert.equal(filled().getSnapshot().canSubmit, true);
  const idle = createCaptainInterestForm(origin);
  idle.focus(true).dispose();
  await idle.submit(idle.getSnapshot());
  assert.equal(idle.getSnapshot().kind, "editing");
  assert.equal(network.mock.callCount(), 1);
});


test("confirmed receipt is irrevocable even if cleanup occurs during notification", async t => {
  const form = filled();
  t.mock.method(globalThis, "fetch", async () => receipt({ received: true }, 202));
  const unsubscribe = form.subscribe(() => {
    if (form.getSnapshot().kind === "received") form.visit.dispose();
  });
  await form.submit();
  unsubscribe();
  assert.equal(form.getSnapshot().kind, "received");
});

test("invalid environment never dispatches or invents an uncertain receipt", async t => {
  const network = t.mock.method(globalThis, "fetch", async () => assert.fail("unsafe origin dispatched"));
  const form = filled("http://dsh.example.invalid");
  await form.submit();
  assert.equal(form.getSnapshot().kind, "unavailable");
  assert.equal(form.getSnapshot().canSubmit, false);
  assert.equal(form.getSnapshot().draft.phone, "");
  assert.equal(network.mock.callCount(), 0);
});

test("complete owner scalar domain remains submittable through the form", async t => {
  const form = filled();
  form.setField("name", "😀".repeat(100));
  form.setField("city", "😀".repeat(80));
  form.setField("district", "😀".repeat(100));
  form.setField("experienced", true);
  form.setField("details", "😀".repeat(200));
  assert.equal(form.getSnapshot().canSubmit, true);
  const network = t.mock.method(globalThis, "fetch", async (_url, init) => {
    const body = JSON.parse(init.body);
    assert.equal(body.name, "😀".repeat(100));
    assert.equal(body.city, "😀".repeat(80));
    assert.equal(body.district, "😀".repeat(100));
    assert.equal(body.experienceDetails, "😀".repeat(200));
    return receipt({ received: true }, 202);
  });
  await form.submit();
  assert.equal(form.getSnapshot().kind, "received");
  assert.equal(network.mock.callCount(), 1);
});

test("oversized interior spacing is rejected without quadratic preprocessing", () => {
  const form = filled();
  const input = "A" + " ".repeat(100_000) + "B";
  const start = performance.now();
  form.setField("name", input);
  const elapsed = performance.now() - start;
  assert.equal(form.getSnapshot().draft.name, input);
  assert.equal(form.getSnapshot().canSubmit, false);
  // Generous upper bound: this operation scans only the two edges and the
  // owner SDK rejects the oversized value before allocating a wire body.
  assert.ok(elapsed < 2500, `input preprocessing took ${elapsed}ms`);
});

test("ordinary Unicode edge spaces are normalized but controls and internal spacing are preserved", async t => {
  const form = filled();
  const edge = "\u0020\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u202f\u205f\u3000";
  const name = "اسم\u2003تجريبي";
  for (const invalid of ["\t", "\n", "\u0085", "\ufeff", "\ud800"]) {
    form.setField("name", edge + name + invalid + edge);
    assert.equal(form.getSnapshot().canSubmit, false);
  }
  form.setField("name", edge + name + edge);
  form.setField("phone", edge + "+٩٦٧۷۷۱۲۳۴۵۶۷" + edge);
  form.setField("city", edge + "صنعاء" + edge);
  form.setField("district", edge + "حي تجريبي" + edge);
  form.setField("experienced", true);
  form.setField("details", edge.repeat(50) + "خبرة" + edge.repeat(50));
  assert.equal(form.getSnapshot().canSubmit, true);
  assert.equal(form.getSnapshot().draft.name, edge + name + edge);
  const network = t.mock.method(globalThis, "fetch", async (_url, init) => {
    assert.deepEqual(JSON.parse(init.body), {
      name, phone: "+967771234567", city: "صنعاء", district: "حي تجريبي",
      vehicleType: "MOTORCYCLE", plateRegistered: false, phoneType: "SMART",
      experienced: true, experienceDetails: "خبرة",
    });
    return receipt({ received: true }, 202);
  });
  await form.submit();
  assert.equal(form.getSnapshot().kind, "received");
  assert.equal(network.mock.callCount(), 1);
});

test("retired editable visit cannot dispatch a queued submission", async t => {
  const form = filled();
  const network = t.mock.method(globalThis, "fetch", async () => receipt({ received: true }, 202));
  const stale = form.getSnapshot();
  form.visit.dispose();
  await form.owner.submit(stale);
  assert.equal(network.mock.callCount(), 0);
  assert.equal(form.getSnapshot().canSubmit, false);
  assert.equal(form.getSnapshot().draft.phone, "");
});

test("temporary native blur withdraws stale actions and preserves only an unsent draft", async t => {
  const form = filled();
  const old = form.getSnapshot();
  const network = t.mock.method(globalThis, "fetch", async () => receipt({ received: true }, 202));
  form.visit.setActive(false);
  assert.equal(form.getSnapshot().canSubmit, false);
  assert.equal(form.getSnapshot().draft, old.draft);
  await form.owner.submit(old);
  form.visit.setActive(true);
  form.owner.setField(old.interaction, "name", "Stale input");
  await form.owner.submit(old);
  assert.equal(form.getSnapshot().draft, old.draft);
  assert.equal(network.mock.callCount(), 0);
  await form.submit();
  assert.equal(form.getSnapshot().kind, "received");
  assert.equal(network.mock.callCount(), 1);
});

test("retirement during pending publication prevents dispatch and clears contact fields", async t => {
  const form = filled();
  const network = t.mock.method(globalThis, "fetch", async () => receipt({ received: true }, 202));
  const unsubscribe = form.subscribe(() => {
    if (form.getSnapshot().kind === "pending") form.visit.dispose();
  });
  await form.submit();
  unsubscribe();
  assert.equal(network.mock.callCount(), 0);
  assert.equal(form.getSnapshot().canSubmit, false);
  assert.equal(form.getSnapshot().draft.phone, "");
});

test("a dispatched attempt interrupted by native blur never replays on restoration", async t => {
  const form = filled();
  let resolve;
  const network = t.mock.method(globalThis, "fetch", () => new Promise(done => { resolve = done; }));
  const pending = form.submit();
  form.visit.setActive(false);
  form.visit.setActive(true);
  resolve(receipt({ received: true }, 202));
  await pending;
  await form.submit();
  assert.equal(network.mock.callCount(), 1);
  assert.equal(form.getSnapshot().kind, "unknown");
  assert.equal(form.getSnapshot().draft.phone, "");
});

test("one Captain configuration keeps named browser destinations distinct from native endpoints", async () => {
  const { captainOwnerConfiguration } = await import("../access/owner-configuration.ts");
  const screen = readFileSync(new URL("./captain-interest-screen.tsx", import.meta.url), "utf8");
  assert.match(screen, /captainOwnerConfiguration\(Platform\.OS, __DEV__\)/);
  const names = ["IDENTITY", "DSH", "WLT"];
  const keys = names.flatMap(name => ["EXPO_PUBLIC_BTHWANI_BROWSER_" + name + "_ORIGIN", "EXPO_PUBLIC_BTHWANI_ISOLATED_" + name + "_ORIGIN"]);
  const original = keys.map(key => [key, process.env[key]]);
  try {
    for (const key of keys) delete process.env[key];
    const defaultBrowser = captainOwnerConfiguration("web");
    assert.deepEqual([defaultBrowser.identityOrigin, defaultBrowser.dshOrigin, defaultBrowser.wltOrigin], ["http://identity.bthwani.localhost:3211","http://dsh.bthwani.localhost:3212","http://wlt.bthwani.localhost:3213"]);
    assert.equal(captainOwnerConfiguration("android", true).dshOrigin, "");
    process.env.EXPO_PUBLIC_BTHWANI_BROWSER_IDENTITY_ORIGIN = "http://identity.bthwani.localhost:4211";
    process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN = "http://dsh.bthwani.localhost:4212";
    process.env.EXPO_PUBLIC_BTHWANI_BROWSER_WLT_ORIGIN = "http://wlt.bthwani.localhost:4213";
    process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_IDENTITY_ORIGIN = "http://127.0.0.1:3211";
    process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_DSH_ORIGIN = "http://127.0.0.1:3212";
    process.env.EXPO_PUBLIC_BTHWANI_ISOLATED_WLT_ORIGIN = "http://127.0.0.1:3213";
    const browser = captainOwnerConfiguration("web", true);
    const native = captainOwnerConfiguration("android", true);
    assert.deepEqual([browser.identityOrigin, browser.dshOrigin, browser.wltOrigin], [
      "http://identity.bthwani.localhost:4211", "http://dsh.bthwani.localhost:4212", "http://wlt.bthwani.localhost:4213",
    ]);
    assert.deepEqual([native.identityOrigin, native.dshOrigin, native.wltOrigin], [
      "http://127.0.0.1:3211", "http://127.0.0.1:3212", "http://127.0.0.1:3213",
    ]);
    process.env.EXPO_PUBLIC_BTHWANI_BROWSER_DSH_ORIGIN = "";
    assert.equal(captainOwnerConfiguration("web").dshOrigin, "");
    assert.equal(captainOwnerConfiguration("android", true).dshOrigin, native.dshOrigin);
    assert.ok(Object.isFrozen(browser) && Object.isFrozen(native));
  } finally {
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("browser visit withdraws stale edits and cannot replay an interrupted submission", async t => {
  const win = new EventTarget(), doc = new EventTarget();
  doc.visibilityState = "visible";
  doc.hasFocus = () => true;
  const native = { currentState: "active", addEventListener() { assert.fail("Web subscribed to native AppState"); } };
  globalThis.window = win;
  globalThis.document = doc;
  const form = createCaptainInterestForm(origin);
  let stop;
  try {
    stop = bindRouteFocus("web", native, form);
    const set = (key, value) => form.setField(form.getSnapshot().interaction, key, value);
    set("name", "اسم تجريبي");
    set("phone", "+967771234567");
    set("city", "صنعاء");
    set("district", "حي تجريبي");
    set("plate", false);
    const before = form.getSnapshot();
    assert.equal(before.canSubmit, true);
    win.dispatchEvent(new Event("blur"));
    assert.equal(form.getSnapshot().canSubmit, false);
    assert.equal(form.getSnapshot().draft, before.draft);
    let resolve;
    const network = t.mock.method(globalThis, "fetch", async () => new Promise(done => { resolve = done; }));
    await form.submit(before);
    assert.equal(network.mock.callCount(), 0);
    doc.dispatchEvent(new Event("visibilitychange"));
    assert.equal(form.getSnapshot().canSubmit, false);
    win.dispatchEvent(new Event("focus"));
    const fresh = form.getSnapshot();
    assert.equal(fresh.canSubmit, true);
    assert.notEqual(fresh.interaction, before.interaction);
    form.setField(before.interaction, "name", "stale");
    assert.equal(form.getSnapshot().draft.name, before.draft.name);
    const pending = form.submit(fresh);
    win.dispatchEvent(new Event("pagehide"));
    resolve(receipt({ received: true }, 202));
    await pending;
    win.dispatchEvent(new Event("pageshow"));
    assert.equal(form.getSnapshot().kind, "unknown");
    assert.equal(form.getSnapshot().draft.phone, "");
    await form.submit(form.getSnapshot());
    assert.equal(network.mock.callCount(), 1);
  } finally {
    stop?.();
    delete globalThis.window;
    delete globalThis.document;
  }
});
