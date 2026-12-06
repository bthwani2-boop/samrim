import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { capturePaymentProof as captureOriginalPaymentProof, paymentFixtureSpec, requestFunding, verifyPaymentFixture, verifyPaymentImage, verifyProvider } from "./smoke.mjs";

test("native fixture admission binds ownership, platform, isolation and bounded lifetime", () => {
  const id = "a".repeat(64);
  const candidate = { id: "sha256:" + "b".repeat(64), manifest: "sha256:" + "c".repeat(64),
    content: { Config: { Entrypoint: ["/docker-entrypoint.sh"], Cmd: null } } };
  const token = "11111111-1111-4111-8111-111111111111";
  const spec = paymentFixtureSpec(candidate, token);
  assert.deepEqual(spec.command, ["timeout", "-s", "TERM", "-k", "10", "600", "/docker-entrypoint.sh"]);
  assert.deepEqual(spec.launch, ["run", "--rm", "-d", "--pull", "never", "--platform", "linux/amd64",
    "--name", spec.name, "--label", "com.bthwani.smoke-run=" + token, "--network", "none",
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--entrypoint", "/bin/busybox",
    candidate.id, ...spec.command]);
  const omittedCmd = structuredClone(candidate);
  delete omittedCmd.content.Config.Cmd;
  assert.deepEqual(paymentFixtureSpec(omittedCmd, token), spec);
  const actual = { Id: id, Name: "/" + spec.name, Path: "/bin/busybox", Args: spec.command,
    Config: { Image: candidate.id, Labels: { [spec.label]: token }, User: "1000:1000" },
    ImageManifestDescriptor: { digest: candidate.manifest }, Mounts: [],
    HostConfig: { AutoRemove: true, NetworkMode: "none", PortBindings: {}, CapDrop: ["ALL"], SecurityOpt: ["no-new-privileges"] } };
  verifyPaymentFixture(actual, spec, id);
  for (const mutate of [
    x => { x.Id = "d".repeat(64); },
    x => { x.Name = "/another"; },
    x => { x.Config.Labels[spec.label] = "other"; },
    x => { x.Config.Image = "another"; },
    x => { x.ImageManifestDescriptor.digest = "another"; },
    x => { x.HostConfig.AutoRemove = false; },
    x => { x.HostConfig.NetworkMode = "bridge"; },
    x => { x.HostConfig.PortBindings = { "8080/tcp": [{}] }; },
    x => { x.Mounts.push({ Type: "volume" }); },
    x => { x.HostConfig.CapDrop = []; },
    x => { x.HostConfig.SecurityOpt = []; },
    x => { x.Config.User = "0:0"; },
    x => { x.Path = "/docker-entrypoint.sh"; },
    x => { x.Args = ["/docker-entrypoint.sh"]; },
  ]) {
    const changed = structuredClone(actual);
    mutate(changed);
    assert.throws(() => verifyPaymentFixture(changed, spec, id), /PAYMENT_/);
  }
  assert.throws(() => paymentFixtureSpec(candidate, "invalid"), /PAYMENT_/);
  assert.throws(() => paymentFixtureSpec({ ...candidate, content: { Config: { Entrypoint: [], Cmd: null } } }, token), /PAYMENT_/);
});

test("image admission preserves upstream ancestry and requires exactly the package and fixture layers", () => {
  const base = { Os: "linux", Architecture: "amd64", RootFS: { Layers: ["a", "b"] },
    Config: { Entrypoint: ["/docker-entrypoint.sh"], Cmd: null, Healthcheck: { Test: ["CMD", "wget"] } } };
  const candidate = structuredClone(base);
  candidate.RootFS.Layers.push("package-upgrade", "fixture-copy");
  candidate.Config.User = "1000:1000";
  candidate.Config.Labels = { "com.bthwani.source-mode": "local-worktree",
    "com.bthwani.source-sha": "", "org.opencontainers.image.revision": "" };
  verifyPaymentImage(candidate, base);
  for (const mutate of [
    image => image.RootFS.Layers.splice(2, 1),
    image => image.RootFS.Layers.push("unexpected"),
    image => { image.RootFS.Layers[0] = "different-base"; },
    image => { image.Config.User = "0:0"; },
    image => { image.Config.Entrypoint = ["/unexpected"]; },
    image => { image.Config.Healthcheck = null; },
    image => { image.Config.Labels["com.bthwani.source-mode"] = "unknown"; },
  ]) {
    const altered = structuredClone(candidate);
    mutate(altered);
    assert.throws(() => verifyPaymentImage(altered, base), /PAYMENT_IMAGE_/);
  }
});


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
    res.end(response.wireBody ?? response.body ?? JSON.stringify(response.jsonBody));
  };
}

test("one fixture proof binds module-relative executable inputs and saved fixture bytes", async t => {
  const originalProof = captureOriginalPaymentProof();
  const repo = mkdtempSync(join(tmpdir(), "bthwani-payment-proof-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const owner = join(repo, "tests", "infra", "payment-mock");
  const security = join(repo, "tools", "security", "verify-secrets.mjs");
  mkdirSync(owner, { recursive: true });
  mkdirSync(join(repo, "tools", "security"), { recursive: true });
  cpSync(directory, join(owner, "mappings"), { recursive: true });
  for (const name of ["Dockerfile", ".dockerignore", "smoke.mjs"]) {
    cpSync(new URL("./" + name, import.meta.url), join(owner, name));
  }
  cpSync(new URL("../../../tools/security/verify-secrets.mjs", import.meta.url), security);
  const nodeVersion = join(repo, ".node-version");
  writeFileSync(nodeVersion, process.versions.node + "\n");
  const { capturePaymentProof } = await import(pathToFileURL(join(owner, "smoke.mjs")).href);
  const proof = capturePaymentProof();
  assert.deepEqual(proof.cases, originalProof.cases);
  assert.deepEqual(proof.mappings, originalProof.mappings);
  proof.verifyCurrent();
  writeFileSync(join(repo, "unrelated.txt"), "peer work\n");
  proof.verifyCurrent();

  const extra = join(owner, "mappings", "ignored.json");
  writeFileSync(extra, "{}");
  assert.throws(() => proof.verifyCurrent(), /PAYMENT_FIXTURE_PATH/);
  rmSync(extra);
  for (const source of [join(owner, "smoke.mjs"), security]) {
    const original = readFileSync(source);
    writeFileSync(source, Buffer.concat([original, Buffer.from("\n// Changed executable input.\n")]));
    assert.throws(() => proof.verifyCurrent(), /PAYMENT_PROOF_INPUTS_CHANGED/);
    assert.throws(() => capturePaymentProof(), /PAYMENT_PROOF_INPUTS_CHANGED/);
    writeFileSync(source, original);
    proof.verifyCurrent();
  }
  const accepted = join(owner, "mappings", "cash-in-accepted-01.json");
  const mapping = JSON.parse(readFileSync(accepted, "utf8"));
  mapping.response.jsonBody.amountYer = "999";
  writeFileSync(accepted, JSON.stringify(mapping));
  assert.throws(() => proof.verifyCurrent(), /PAYMENT_PROOF_INPUTS_CHANGED/);
  assert.equal(proof.cases.get("cash-in-accepted-01").jsonBody.amountYer, "17");
  const updated = capturePaymentProof();
  assert.equal(updated.cases.get("cash-in-accepted-01").jsonBody.amountYer, "999");
  updated.verifyCurrent();
  for (const name of [".dockerignore", "Dockerfile"]) {
    const path = join(owner, name);
    const original = readFileSync(path);
    writeFileSync(path, Buffer.concat([original, Buffer.from("\n# Changed build input.\n")]));
    assert.throws(() => updated.verifyCurrent(), /PAYMENT_PROOF_INPUTS_CHANGED/);
    writeFileSync(path, original);
    updated.verifyCurrent();
  }
  writeFileSync(nodeVersion, "0.0.0\n");
  assert.throws(() => capturePaymentProof(), /PAYMENT_NODE_VERSION/);
  originalProof.verifyCurrent();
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
    response => { if (response.jsonBody?.reference === "cash-in-captain-accepted-01") response.jsonBody.purpose = "CUSTOMER_BALANCE_FUNDING"; return response; },
    response => { if (response.jsonBody?.reference === "cash-in-captain-accepted-01") response.jsonBody.feeYer = "3"; return response; },
    response => { if (response.jsonBody?.reference === "cash-in-accepted-01") response.jsonBody.actorId = "wrong"; return response; },
    response => { if (response.jsonBody?.reference === "cash-in-accepted-01") response.jsonBody.purpose = "CAPTAIN_BALANCE_FUNDING"; return response; },
    response => { if (response.jsonBody?.reference === "cash-in-accepted-01") response.jsonBody.amountYer = "18"; return response; },
    response => { if (response.jsonBody?.reference === "cash-in-accepted-01") response.jsonBody.currency = "USD"; return response; },
    response => { if (response.jsonBody?.reference === "cash-in-accepted-01") response.headers["Cache-Control"] = "public"; return response; },
    response => { if (response.jsonBody?.reference === "cash-in-accepted-01") response.status = 201; return response; },
    response => { if (response.jsonBody?.reference === "cash-in-redirect-01") response.headers.Location = "http://example.invalid/wrong"; return response; },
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
        if (response.jsonBody?.reference === reference) {
          response.headers[field] = [response.headers[field], extra];
        }
        return response;
      }));
      await assert.rejects(verifyProvider(port), /PAYMENT_HEADER/);
    });
  }
});

test("HTTP field admission removes only optional ASCII whitespace", async t => {
  const accepted = "cash-in-accepted-01";
  const port = await localServer(t, (_req, res) => {
    res.writeHead(200, {
      "Cache-Control": " \tno-store\t ",
      "Content-Type": "application/json\u00a0",
      "X-Opaque": "value\u00a0",
    }).end("{}");
  });
  const actual = await requestFunding(port, accepted);
  assert.deepEqual(actual.headers["cache-control"], ["no-store"]);
  assert.deepEqual(actual.headers["content-type"], ["application/json\u00a0"]);
  assert.deepEqual(actual.headers["x-opaque"], ["value\u00a0"]);
  for (const field of ["Cache-Control", "Content-Type"]) {
    const malformed = await localServer(t, serveFixtures(response => {
      if (response.jsonBody?.reference === accepted) response.headers[field] += "\u00a0";
      return response;
    }));
    await assert.rejects(verifyProvider(malformed), /PAYMENT_HEADER/);
  }
});
test("nonredirect and missing fixtures cannot advertise a redirect destination", async t => {
  const port = await localServer(t, serveFixtures(response => {
    if (response.jsonBody?.reference === "cash-in-accepted-01") {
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
        if (response.jsonBody?.reference === "cash-in-accepted-01") mutate(response);
        return response;
      }));
      await assert.rejects(verifyProvider(port), error);
    });
  }
});

test("equivalent JSON ordering, escaping, spacing and benign trailers remain admissible", async t => {
  const port = await localServer(t, serveFixtures(response => {
    if (response.jsonBody?.reference === "cash-in-accepted-01") {
      const reordered = Object.fromEntries(Object.entries(response.jsonBody).reverse());
      response.wireBody = JSON.stringify(reordered, null, 2).replace('"status"', '"statu\\u0073"');
      response.wireTrailers = { "Server-Timing": "mock;dur=1" };
    }
    return response;
  }));
  await verifyProvider(port);
});

test("receipt and statement wire evidence must match the admitted fixtures", async t => {
  for (const mutate of [
    response => { if (response.jsonBody?.reference === "receipt-merchant-paid-01") response.jsonBody.destinationId = "wrong"; },
    response => { if (response.headers["Content-Type"] === "text/csv") response.body += "unapproved,extra,row\n"; },
  ]) {
    const port = await localServer(t, serveFixtures(response => { mutate(response); return response; }));
    await assert.rejects(verifyProvider(port), /PAYMENT_/);
  }
});
