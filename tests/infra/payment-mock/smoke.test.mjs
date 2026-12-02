import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { capturePaymentProof, requestFunding, verifyProvider } from "./smoke.mjs";

async function localServer(t, handler) {
  const server = createServer(handler);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return server.address().port;
}

const directory = new URL("./mappings/", import.meta.url);
const fixtures = new Map(readdirSync(directory).filter(file => file.endsWith(".json")).map(file => {
  const mapping = JSON.parse(readFileSync(new URL(file, directory), "utf8"));
  return [mapping.request.url, mapping.response];
}));

function serveFixtures(transform = response => response, missingHeaders = {}) {
  return async (req, res) => {
    const source = fixtures.get(req.url);
    if (!source) { res.writeHead(404, missingHeaders).end(); return; }
    const response = transform(structuredClone(source));
    if (response.fixedDelayMilliseconds) await sleep(response.fixedDelayMilliseconds);
    if (res.destroyed) return;
    if (response.wireTrailers && response.announceTrailers !== false) {
      response.headers.Trailer = Object.keys(response.wireTrailers).join(", ");
    }
    res.writeHead(response.status, response.headers);
    if (response.wireTrailers) res.addTrailers(response.wireTrailers);
    res.end(response.wireBody ?? JSON.stringify(response.jsonBody));
  };
}

test("native Git proof admits unrelated commits but rejects changed proof or image inputs", t => {
  const repo = mkdtempSync(join(tmpdir(), "bthwani-payment-proof-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const owner = join(repo, "payment");
  const git = (...args) => execFileSync("git", ["-C", repo, ...args],
    { encoding: "utf8", windowsHide: true, timeout: 10000 }).trim();
  const commit = message => {
    git("add", "--", ".");
    git("-c", "user.name=Payment Proof", "-c", "user.email=payment-proof@example.invalid",
      "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", message);
    return git("rev-parse", "HEAD");
  };
  git("init", "--quiet");
  mkdirSync(owner);
  cpSync(directory, join(owner, "mappings"), { recursive: true });
  writeFileSync(join(owner, "Dockerfile"), "FROM scratch\n");
  writeFileSync(join(owner, ".dockerignore"), "**\n!mappings/cash-in-*.json\n");
  writeFileSync(join(owner, "smoke.mjs"), "// fixture proof\n");
  writeFileSync(join(repo, ".gitignore"), "payment/mappings/ignored.json\n");
  writeFileSync(join(repo, ".node-version"), process.versions.node + "\n");
  const revision = commit("image inputs");
  const proof = capturePaymentProof(owner, revision);
  writeFileSync(join(repo, "unrelated.txt"), "peer work\n");
  const peer = commit("unrelated work");
  assert.notEqual(peer, revision);
  assert.equal(proof.verifyCurrent(), peer);

  const ignored = join(owner, "mappings", "ignored.json");
  writeFileSync(ignored, "{}");
  assert.throws(() => proof.verifyCurrent(), /PAYMENT_IGNORED_FIXTURE/);
  rmSync(ignored);
  const untracked = join(owner, "unexpected.mjs");
  writeFileSync(untracked, "// untracked proof input\n");
  assert.throws(() => proof.verifyCurrent(), /PAYMENT_PROOF_INPUTS_DIRTY/);
  rmSync(untracked);

  const source = join(owner, "smoke.mjs");
  writeFileSync(source, "// changed proof\n");
  assert.throws(() => proof.verifyCurrent(), /PAYMENT_PROOF_INPUTS_DIRTY/);
  commit("changed proof");
  assert.throws(() => proof.verifyCurrent(), /PAYMENT_PROOF_INPUTS_CHANGED/);
  const next = capturePaymentProof(owner, revision);
  const accepted = join(owner, "mappings", "cash-in-accepted-01.json");
  const mapping = JSON.parse(readFileSync(accepted, "utf8"));
  mapping.response.jsonBody.amountYer = "999";
  writeFileSync(accepted, JSON.stringify(mapping));
  assert.throws(() => next.verifyCurrent(), /PAYMENT_PROOF_INPUTS_DIRTY/);
  assert.equal(next.cases.get("cash-in-accepted-01").jsonBody.amountYer, "17");
  commit("changed image input");
  assert.throws(() => next.verifyCurrent(), /PAYMENT_PROOF_INPUTS_CHANGED/);
  assert.throws(() => capturePaymentProof(owner, revision), /PAYMENT_BUILD_INPUTS_CHANGED/);
  const updated = capturePaymentProof(owner, git("rev-parse", "HEAD"));
  writeFileSync(join(repo, ".node-version"), "0.0.0\n");
  assert.throws(() => updated.verifyCurrent(), /PAYMENT_PROOF_INPUTS_DIRTY/);
  commit("changed toolchain");
  assert.throws(() => updated.verifyCurrent(), /PAYMENT_PROOF_INPUTS_CHANGED/);
  assert.throws(() => capturePaymentProof(owner, git("rev-parse", "HEAD")), /PAYMENT_NODE_VERSION/);
});

test("direct loopback client distinguishes connected deadline, refusal, reset and partial response", async t => {
  const port = await localServer(t, async (req, res) => {
    if (req.url.endsWith("/reset")) { res.destroy(); return; }
    if (req.url.endsWith("/partial")) { res.writeHead(200); res.write("partial"); }
    await sleep(600);
    if (!res.destroyed) res.end("late");
  });
  await assert.rejects(requestFunding(port, "delayed", 150), { code: "PAYMENT_CONNECTED_TIMEOUT" });
  await assert.rejects(requestFunding(port, "partial", 150), { code: "PAYMENT_REQUEST_TIMEOUT" });
  await assert.rejects(requestFunding(port, "reset", 1000), { code: "ECONNRESET" });
  const closed = createServer();
  await new Promise(resolve => closed.listen(0, "127.0.0.1", resolve));
  const closedPort = closed.address().port;
  await new Promise(resolve => closed.close(resolve));
  await assert.rejects(requestFunding(closedPort, "refused", 1000), { code: "ECONNREFUSED" });
  await assert.rejects(requestFunding(0, "invalid", 1000));
  await assert.rejects(requestFunding(port, "../outside", 1000));
});

test("all synthetic cases, actual connected deadline and recovery are required", async t => {
  const port = await localServer(t, serveFixtures());
  await verifyProvider(port);
});

test("adverse fixture responses reject status, identity, money, headers, redirect and delay drift", async t => {
  const cases = [
    response => { if (response.jsonBody.reference === "cash-in-accepted-01") response.jsonBody.actorId = "wrong"; return response; },
    response => { if (response.jsonBody.reference === "cash-in-accepted-01") response.jsonBody.amountYer = "18"; return response; },
    response => { if (response.jsonBody.reference === "cash-in-accepted-01") response.jsonBody.currency = "USD"; return response; },
    response => { if (response.jsonBody.reference === "cash-in-accepted-01") response.headers["Cache-Control"] = "public"; return response; },
    response => { if (response.jsonBody.reference === "cash-in-accepted-01") response.status = 201; return response; },
    response => { if (response.jsonBody.reference === "cash-in-redirect-01") response.headers.Location = "http://example.invalid/wrong"; return response; },
    response => { if (response.fixedDelayMilliseconds) delete response.fixedDelayMilliseconds; return response; }
  ];
  for (const transform of cases) {
    const port = await localServer(t, serveFixtures(transform));
    await assert.rejects(verifyProvider(port), /PAYMENT_/);
  }
});

test("wire-level field occurrences cannot be hidden by normalized HTTP headers", async t => {
  const cases = [
    ["cash-in-accepted-01", "Content-Type", "text/html"],
    ["cash-in-accepted-01", "Content-Type", "application/json"],
    ["cash-in-accepted-01", "Cache-Control", "public"],
    ["cash-in-redirect-01", "Location", "http://example.invalid/wrong"],
    ["cash-in-redirect-01", "Location", "http://example.invalid/never-follow"]
  ];
  for (const [reference, field, extra] of cases) {
    await t.test(reference + " duplicate " + field + " " + extra, async sub => {
      const port = await localServer(sub, serveFixtures(response => {
        if (response.jsonBody.reference === reference) {
          response.headers[field] = [response.headers[field], extra];
        }
        return response;
      }));
      await assert.rejects(verifyProvider(port), /PAYMENT_HEADER/);
    });
  }
});

test("nonredirect and missing fixtures cannot advertise a redirect destination", async t => {
  const port = await localServer(t, serveFixtures(response => {
    if (response.jsonBody.reference === "cash-in-accepted-01") {
      response.headers.Location = "http://example.invalid/wrong";
    }
    return response;
  }));
  await assert.rejects(verifyProvider(port), /PAYMENT_REDIRECT/);
  const missing = await localServer(t, serveFixtures(undefined, { Location: "http://example.invalid/wrong" }));
  await assert.rejects(verifyProvider(missing), /PAYMENT_MISSING_REDIRECT/);
});

test("complete fixture representation rejects late controls, false coding and lossy JSON", async t => {
  const cases = [
    ["media trailer", response => { response.wireTrailers = { "Content-Type": "text/html" }; }, /PAYMENT_TRAILER/],
    ["cache trailer", response => { response.wireTrailers = { "Cache-Control": "public" }; }, /PAYMENT_TRAILER/],
    ["encoding trailer", response => { response.wireTrailers = { "Content-Encoding": "gzip" }; }, /PAYMENT_TRAILER/],
    ["unannounced location trailer", response => {
      response.wireTrailers = { Location: "http://example.invalid/wrong" };
      response.announceTrailers = false;
    }, /PAYMENT_TRAILER/],
    ["false encoding", response => { response.headers["Content-Encoding"] = "gzip"; }, /PAYMENT_ENCODING/],
    ["duplicate value", response => {
      response.wireBody = '{"status":"FAILED",' + JSON.stringify(response.jsonBody).slice(1);
    }, /PAYMENT_BODY_MEMBERS/],
    ["duplicate escaped name", response => {
      response.wireBody = '{"statu\\u0073":null,' + JSON.stringify(response.jsonBody).slice(1);
    }, /PAYMENT_BODY_MEMBERS/],
    ["overwritten nested value", response => {
      response.wireBody = '{"status":{"nested":"colon: inside string"},' + JSON.stringify(response.jsonBody).slice(1);
    }, /PAYMENT_BODY_MEMBERS/],
    ["invalid UTF-8 in overwritten value", response => {
      response.wireBody = Buffer.concat([
        Buffer.from('{"status":"'), Buffer.from([0xff]),
        Buffer.from('",' + JSON.stringify(response.jsonBody).slice(1))
      ]);
    }, /PAYMENT_RESPONSE_UTF8/]
  ];
  for (const [name, mutate, error] of cases) {
    await t.test(name, async sub => {
      const port = await localServer(sub, serveFixtures(response => {
        if (response.jsonBody.reference === "cash-in-accepted-01") mutate(response);
        return response;
      }));
      await assert.rejects(verifyProvider(port), error);
    });
  }
});

test("equivalent JSON ordering, escaping, spacing and benign trailers remain admissible", async t => {
  const port = await localServer(t, serveFixtures(response => {
    if (response.jsonBody.reference === "cash-in-accepted-01") {
      const reordered = Object.fromEntries(Object.entries(response.jsonBody).reverse());
      response.wireBody = JSON.stringify(reordered, null, 2).replace('"status"', '"statu\\u0073"');
      response.wireTrailers = { "Server-Timing": "mock;dur=1" };
    }
    return response;
  }));
  await verifyProvider(port);
});
