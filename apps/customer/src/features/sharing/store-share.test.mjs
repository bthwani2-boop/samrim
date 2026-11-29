import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { getPublicStore } from "@bthwani/dsh";
import { publicStorefrontPath, verifyStorefrontShare } from "./store-share.ts";

const origin = "https://customer.example";
const freshSignal = () => new AbortController().signal;

test("navigation admits only canonical public Store identifiers", () => {
  for (const id of ["shop-42", "-", "a".repeat(64)]) {
    assert.equal(publicStorefrontPath(id), `/storefront/${id}`);
  }
  for (const id of ["", ".", "..", "../admin", "a/b", "a\\b", "bad\nstore",
    "store name", " store-a", "store-a ", "Store-A", "store_a", "%2fadmin", "\ud800",
    "a".repeat(65), null, ["store-a"]]) {
    assert.equal(publicStorefrontPath(id), "/stores");
  }
});

test("invalid destination never dispatches a public Store read", async () => {
  const read = async () => assert.fail("invalid destination dispatched");
  for (const target of ["", "http://customer.example", "https://customer.example/path",
    "https://customer.example/?a=b", "https://customer.example/#x", "https://user@customer.example",
    "https://customer.example/../", "http://10.0.2.2:18101", " https://customer.example",
    "javascript:alert(1)", null]) {
    assert.equal(await verifyStorefrontShare("store-a", target, read, freshSignal()), null);
  }
  assert.equal(await verifyStorefrontShare("../private", origin, read, freshSignal()), null);
});

test("a fresh read must verify the same Store; owner rejection propagates", async () => {
  const signal = freshSignal();
  let reads = 0;
  const read = async (id, actualSignal) => {
    reads++;
    assert.equal(id, "store-a");
    assert.equal(actualSignal, signal);
    return { id };
  };
  assert.equal(await verifyStorefrontShare("store-a", origin, read, signal), `${origin}/storefront/store-a`);
  assert.equal(await verifyStorefrontShare("store-a", origin, read, signal), `${origin}/storefront/store-a`);
  assert.equal(reads, 2);
  await assert.rejects(verifyStorefrontShare("store-a", origin, async () => ({ id: "store-b" }), signal), /Unexpected public Store/);
  const withdrawn = new Error("NOT_FOUND");
  await assert.rejects(verifyStorefrontShare("store-a", origin, async () => { throw withdrawn; }, signal), error => error === withdrawn);
});

test("pre-abort and late owner resolution cannot publish a share destination", async () => {
  const controller = new AbortController();
  let resolveRead;
  const pending = verifyStorefrontShare("store-a", origin, () => new Promise(resolve => { resolveRead = resolve; }), controller.signal);
  controller.abort();
  resolveRead({ id: "store-a" });
  await assert.rejects(pending, { name: "AbortError" });
  await assert.rejects(verifyStorefrontShare("store-a", origin, async () => assert.fail("aborted request dispatched"), controller.signal),
    { name: "AbortError" });
});

test("actual SDK HTTP recheck binds exact Store and rejects withdrawal, foreign data and redirects", async t => {
  const store = { id: "store-a", name: "متجر", cityId: "sanaa", verticalId: "grocery",
    orderabilityStatus: "CLOSED_BY_SCHEDULE", orderingAvailable: false };
  let mode = "ok";
  const requests = [];
  const server = createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, cookie: req.headers.cookie });
    if (mode === "redirect") { res.writeHead(302, { Location: "/private" }); res.end(); return; }
    res.writeHead(mode === "withdrawn" ? 404 : 200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(mode === "withdrawn" ? { error: "NOT_FOUND" } :
      mode === "wrong" ? { ...store, id: "store-b" } :
      mode === "private" ? { ...store, secretField: "not-public" } : store));
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const owner = `http://127.0.0.1:${server.address().port}`;
  const read = (id, signal) => getPublicStore(owner, id, signal);
  assert.equal(await verifyStorefrontShare("store-a", origin, read, freshSignal()), `${origin}/storefront/store-a`);
  for (const next of ["withdrawn", "wrong", "private", "redirect"]) {
    mode = next;
    await assert.rejects(verifyStorefrontShare("store-a", origin, read, freshSignal()));
  }
  assert.deepEqual(requests, Array.from({ length: 5 }, () => ({
    method: "GET", url: "/v1/public/stores/store-a", auth: undefined, cookie: undefined,
  })));
});
