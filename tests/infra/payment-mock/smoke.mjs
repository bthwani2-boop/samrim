// Disposable synthetic provider contract probe. Never target a shared Compose
// service, follow a redirect, or treat a transport failure as a provider deadline.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { readVerifiedFile } from "../../../tools/security/verify-secrets.mjs";

const loopback = "127.0.0.1";
const root = fileURLToPath(new URL("./", import.meta.url));
const funding = "/sandbox/v1/funding/";
const evidenceRoot = "/sandbox/v1/evidence/";
const fixtureName = /^(?:cash-in|receipt|statement)-[a-z0-9-]+$/;
const fixtureGroups = Object.freeze([["cash-in-", 12], ["receipt-", 8], ["statement-", 3]]);
const fixtureCount = fixtureGroups.reduce((total, [, count]) => total + count, 0);
const fixturePath = reference => reference.startsWith("receipt-") ? evidenceRoot + "receipts/" + reference
  : reference.startsWith("statement-") ? evidenceRoot + "statements/" + reference : funding + reference;
const accepted = "cash-in-accepted-01";
const delayed = "cash-in-delayed-01";
const scenarioSources = Object.freeze([
  [accepted, "CUSTOMER_BALANCE_FUNDING", "SUCCEEDED"],
  ["cash-in-failed-01", "CUSTOMER_BALANCE_FUNDING", "FAILED"],
  ["cash-in-captain-accepted-01", "CAPTAIN_BALANCE_FUNDING", "SUCCEEDED"],
  ["cash-in-captain-failed-01", "CAPTAIN_BALANCE_FUNDING", "FAILED"],
]);
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const initialMetadata = ["content-type", "cache-control", "content-encoding", "location"];

const execute = promisify(execFile);

// Use native curl for both local test fixtures and the isolated Docker probe.
// It owns HTTP framing, connection state and transfer decoding.
async function requestWithCurl(run, port, reference, timeout = 6000, method = "GET") {
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535, "PAYMENT_PORT_INVALID");
  assert.match(reference, /^[a-z0-9-]+$/, "PAYMENT_REFERENCE_INVALID");
  assert.ok(method === "GET" || method === "POST", "PAYMENT_METHOD_INVALID");
  const args = [
    "--disable", "--noproxy", "*", "--http1.1", "--silent", "--request", method,
    "--max-time", String(timeout / 1000), "--max-filesize", "65536",
    "--header", "Accept-Encoding: identity", "--dump-header", "-",
    "--write-out", "%{stderr}%{json}",
    "http://" + loopback + ":" + port + fixturePath(reference),
  ];
  let output;
  try { output = await run(args, timeout + 15000); }
  catch (error) {
    if (!Number.isInteger(error.code) || !error.stderr) throw error;
    output = { stdout: error.stdout, stderr: error.stderr, code: error.code };
  }
  const metrics = JSON.parse(output.stderr.toString("utf8"));
  const code = output.code ?? 0;
  assert.equal(metrics.exitcode, code, "PAYMENT_CURL_EXIT_MISMATCH");
  if (code !== 0) {
    let reason = "PAYMENT_TRANSPORT_ERROR";
    if (code === 28) reason = metrics.num_connects === 1 && metrics.http_code === 0 &&
      metrics.time_connect > 0 && metrics.time_starttransfer === 0
      ? "PAYMENT_CONNECTED_TIMEOUT" : "PAYMENT_REQUEST_TIMEOUT";
    else if (code === 7) reason = "ECONNREFUSED";
    // libcurl can reject malformed HTTP (including conflicting Location
    // fields) before emitting the complete header block. Never admit it.
    else if (code === 8) reason = "PAYMENT_HEADER_PROTOCOL";
    else if (code === 52 || code === 56) reason = "ECONNRESET";
    else if (code === 63) reason = "PAYMENT_RESPONSE_TOO_LARGE";
    throw Object.assign(new Error(reason), { code: reason });
  }
  const wire = output.stdout;
  const end = wire.indexOf("\r\n\r\n");
  assert.ok(end >= 0, "PAYMENT_RESPONSE_INCOMPLETE");
  const [statusLine, ...lines] = wire.subarray(0, end).toString("latin1").split("\r\n");
  const status = /^HTTP\/1\.[01] ([0-9]{3})(?: |$)/.exec(statusLine);
  assert.ok(status && Number(status[1]) === metrics.http_code, "PAYMENT_STATUS_INVALID");
  const headers = Object.create(null);
  for (const line of lines) {
    const field = /^([!#$%&'*+.^_a-zA-Z0-9|~-]+):[ \t]*(.*)$/.exec(line);
    assert.ok(field, "PAYMENT_HEADER_INVALID");
    const name = field[1].toLowerCase();
    headers[name] ??= [];
    // RFC 9110 section 5.6.3: HTTP OWS is SP / HTAB, not Unicode whitespace.
    // Retain opaque obs-text so exact fixture comparisons cannot hide it.
    const value = field[2].replace(/[ \t]+$/u, "");
    assert.ok(/^[\t\x20-\x7e\x80-\xff]*$/u.test(value), "PAYMENT_HEADER_INVALID");
    headers[name].push(value);
  }
  const length = metrics.size_download;
  assert.ok(Number.isInteger(length) && length >= 0 && length <= 65536 &&
    wire.length >= end + 4 + length, "PAYMENT_RESPONSE_LENGTH");
  for (const line of wire.subarray(end + 4 + length).toString("latin1").split("\r\n").filter(Boolean)) {
    const field = /^([!#$%&'*+.^_a-zA-Z0-9|~-]+):/.exec(line);
    assert.ok(field, "PAYMENT_TRAILER_INVALID");
    assert.ok(!initialMetadata.includes(field[1].toLowerCase()), "PAYMENT_TRAILER " + field[1]);
  }
  assert.equal(headers["content-encoding"], undefined, "PAYMENT_ENCODING");
  let body;
  try { body = utf8.decode(wire.subarray(end + 4, end + 4 + length)); }
  catch (cause) { throw new Error("PAYMENT_RESPONSE_UTF8", { cause }); }
  return { status: Number(status[1]), headers, body, elapsed: metrics.time_total * 1000 };
}

const nativeCurl = (args, timeout) => execute(process.platform === "win32" ? "curl.exe" : "curl",
  args, { encoding: "buffer", windowsHide: true, timeout, maxBuffer: 256 * 1024 });

export function requestFunding(port, reference, timeout) {
  return requestWithCurl(nativeCurl, port, reference, timeout);
}

function fixtureCases(mappings) {
  const cases = mappings.map(mapping => {
    const reference = mapping.request.url.split("/").at(-1);
    assert.match(reference, fixtureName, "PAYMENT_FIXTURE_NAME");
    if (reference.startsWith("statement-")) {
      assert.equal(mapping.response.jsonBody, undefined, "PAYMENT_STATEMENT_JSON");
      assert.equal(typeof mapping.response.body, "string", "PAYMENT_STATEMENT_BODY");
      assert.equal(mapping.response.headers["Content-Type"], "text/csv", "PAYMENT_STATEMENT_TYPE");
    } else {
      assert.equal(mapping.response.jsonBody.reference, reference, "PAYMENT_FIXTURE_REFERENCE");
    }
    assert.equal(mapping.request.url, fixturePath(reference), "PAYMENT_FIXTURE_PATH");
    assert.equal(mapping.request.method, "GET", "PAYMENT_FIXTURE_METHOD");
    return [reference, mapping.response];
  });
  const result = new Map(cases);
  assert.equal(cases.length, fixtureCount, "PAYMENT_FIXTURE_COUNT");
  for (const [prefix, count] of fixtureGroups) {
    assert.equal(cases.filter(([reference]) => reference.startsWith(prefix)).length, count, "PAYMENT_FIXTURE_GROUP");
  }
  assert.equal(result.size, cases.length, "PAYMENT_FIXTURE_DUPLICATE");
  assert.ok(result.has(delayed) && scenarioSources.every(([reference]) => result.has(reference)), "PAYMENT_FIXTURE_MISSING");
  return result;
}

function verifyFixtureBody(body, expected, reference) {
  // All fixture documents are flat records of strings. Native JSON.parse owns
  // grammar and value interpretation, but discards earlier duplicate members.
  // Once exact parsed equality proves the flat shape, counting structural
  // member separators outside valid JSON strings proves no occurrence was lost.
  assert.ok(Object.values(expected).every(value => typeof value === "string"), "PAYMENT_FIXTURE_SHAPE");
  assert.deepEqual(JSON.parse(body), expected, "PAYMENT_BODY " + reference);
  let members = 0;
  for (const [token] of body.matchAll(/"(?:[^"\\]|\\.)*"|:/gu)) {
    if (token === ":") members++;
  }
  assert.equal(members, Object.keys(expected).length, "PAYMENT_BODY_MEMBERS " + reference);
}

function verifyResponse(actual, expected, reference) {
  assert.equal(actual.status, expected.status, "PAYMENT_STATUS " + reference);
  const fields = new Map(Object.entries(expected.headers).map(([key, value]) => [key.toLowerCase(), value]));
  for (const [key, value] of fields) {
    assert.deepEqual(actual.headers[key], [value], "PAYMENT_HEADER " + reference + " " + key);
  }
  if (!fields.has("location")) {
    assert.equal(actual.headers.location, undefined, "PAYMENT_REDIRECT " + reference);
  }
  if (typeof expected.body === "string") {
    assert.equal(actual.body, expected.body, "PAYMENT_STATEMENT_BODY " + reference);
  } else {
    verifyFixtureBody(actual.body, expected.jsonBody, reference);
  }
  if (expected.fixedDelayMilliseconds) {
    assert.ok(actual.elapsed >= expected.fixedDelayMilliseconds - 100, "PAYMENT_DELAY " + reference);
  }
}

async function waitForProvider(request) {
  const deadline = performance.now() + 30000;
  for (;;) {
    try {
      return await request(accepted, 2000);
    } catch (error) {
      if (performance.now() >= deadline ||
          !["ECONNREFUSED", "ECONNRESET", "PAYMENT_REQUEST_TIMEOUT", "PAYMENT_CONNECTED_TIMEOUT"].includes(error.code)) {
        throw error;
      }
      await sleep(250);
    }
  }
}

async function verifyRequests(request, cases) {
  verifyResponse(await waitForProvider(request), cases.get(accepted), accepted);
  for (const [reference, expected] of cases) {
    if (reference !== accepted) verifyResponse(await request(reference), expected, reference);
  }
  for (const reference of ["cash-in-not-configured", "receipt-not-configured", "statement-not-configured"]) {
    const missing = await request(reference);
    assert.equal(missing.status, 404, "PAYMENT_MISSING_STATUS");
    assert.equal(missing.headers.location, undefined, "PAYMENT_MISSING_REDIRECT");
  }
  await assert.rejects(request(delayed, 1000), { code: "PAYMENT_CONNECTED_TIMEOUT" });
  verifyResponse(await request(accepted), cases.get(accepted), accepted);
}

export async function verifyProvider(port) {
  const proof = capturePaymentProof();
  await verifyRequests((reference, timeout) => requestFunding(port, reference, timeout), proof.cases);
  proof.verifyCurrent();
}

function docker(args, timeout = 30000) {
  return execFileSync("docker", args, { encoding: "utf8", windowsHide: true, timeout }).trim();
}

// Both native probes consume one module-relative input inventory. Executable
// inputs are bound when this module loads, so later fixture captures cannot
// relabel already loaded code after a source edit.
const inputLimit = 4 * 1024 * 1024;
const executablePaths = new Map([
  ["smoke.mjs", fileURLToPath(import.meta.url)],
  ["../../../tools/security/verify-secrets.mjs",
    fileURLToPath(import.meta.resolve("../../../tools/security/verify-secrets.mjs"))],
]);
function readExecutableInputs() {
  return new Map([...executablePaths].map(([name, path]) =>
    [name, readVerifiedFile(path, inputLimit).bytes]));
}
const loadedExecutableInputs = readExecutableInputs();

export function capturePaymentProof() {
  function snapshot() {
    const files = readExecutableInputs();
    assert.deepEqual(files, loadedExecutableInputs, "PAYMENT_PROOF_INPUTS_CHANGED: executable source; start a fresh process");
    const names = readdirSync(join(root, "mappings")).sort();
    assert.ok(names.length === fixtureCount &&
      names.every(name => name.endsWith(".json") && fixtureName.test(name.slice(0, -5))),
    "PAYMENT_FIXTURE_PATH");
    for (const path of ["Dockerfile", ".dockerignore", ...names.map(name => "mappings/" + name)]) {
      files.set(path, readVerifiedFile(join(root, path), inputLimit).bytes);
    }
    const version = readVerifiedFile(join(root, "../../../.node-version"), 128).bytes;
    assert.equal(utf8.decode(version).trim(), process.versions.node, "PAYMENT_NODE_VERSION");
    files.set(".node-version", version);
    return files;
  }
  const files = snapshot();
  const mappings = new Map([...files].filter(([path]) => path.startsWith("mappings/")));
  const base = /^FROM (wiremock\/wiremock:[^\s@]+@sha256:[a-f0-9]{64})$/m.exec(utf8.decode(files.get("Dockerfile")))?.[1];
  assert.ok(base, "PAYMENT_PINNED_BASE");
  return {
    base, mappings, cases: fixtureCases([...mappings.values()].map(bytes => JSON.parse(utf8.decode(bytes)))),
    verifyCurrent() { assert.deepEqual(snapshot(), files, "PAYMENT_PROOF_INPUTS_CHANGED"); },
  };
}

// Admit exactly the native package transaction and fixture-copy layers above
// the pinned upstream image. Vulnerability acceptance is a separate scan.
export function verifyPaymentImage(actualImage, base) {
  assert.equal(actualImage.Config.Labels["com.bthwani.source-mode"], "local-worktree", "PAYMENT_IMAGE_SOURCE");
  assert.equal(actualImage.Config.Labels["com.bthwani.source-sha"], "", "PAYMENT_IMAGE_SOURCE_SHA");
  assert.equal(actualImage.Config.Labels["org.opencontainers.image.revision"], "", "PAYMENT_IMAGE_REVISION");
  assert.equal(actualImage.Os, base.Os, "PAYMENT_IMAGE_OS");
  assert.equal(actualImage.Architecture, base.Architecture, "PAYMENT_IMAGE_ARCH");
  assert.equal(actualImage.RootFS.Layers.length, base.RootFS.Layers.length + 2, "PAYMENT_IMAGE_LAYERS");
  assert.deepEqual(actualImage.RootFS.Layers.slice(0, -2), base.RootFS.Layers, "PAYMENT_IMAGE_BASE");
  assert.equal(actualImage.Config.User, "1000:1000", "PAYMENT_IMAGE_USER");
  assert.deepEqual(actualImage.Config.Entrypoint, base.Config.Entrypoint, "PAYMENT_IMAGE_ENTRYPOINT");
  assert.deepEqual(actualImage.Config.Cmd, base.Config.Cmd, "PAYMENT_IMAGE_COMMAND");
  assert.deepEqual(actualImage.Config.Healthcheck, base.Config.Healthcheck, "PAYMENT_IMAGE_HEALTHCHECK");
}


// Native WireMock scenarios deliberately do not advance on GET: a repeated
// inquiry is not a payment event. Only the disposable test controls the
// transition. Derive evidence from the admitted fixtures, not another simulator.
async function verifyStatefulFunding(request, admin, cases) {
  const scenarios = scenarioSources.map(([sourceReference, purpose, status]) => {
    const source = cases.get(sourceReference);
    assert.equal(source.jsonBody.purpose, purpose, "PAYMENT_SCENARIO_PURPOSE");
    assert.equal(source.jsonBody.status, status, "PAYMENT_SCENARIO_SOURCE");
    const reference = sourceReference.replace(/-01$/, "-state");
    assert.ok(!cases.has(reference), "PAYMENT_SCENARIO_REFERENCE");
    const terminal = { ...source, jsonBody: { ...source.jsonBody, reference } };
    const pending = { ...terminal, jsonBody: { ...terminal.jsonBody, status: "PENDING" } };
    return { reference, status, pending, terminal };
  });
  for (const { reference, status, pending, terminal } of scenarios) {
    assert.equal((await request(reference)).status, 404, "PAYMENT_SCENARIO_PREEXISTING");
    for (const [state, response] of [["Started", pending], [status, terminal]]) {
      await admin("POST", "/__admin/mappings", {
        name: reference + "-" + state, priority: 5,
        scenarioName: reference, requiredScenarioState: state,
        request: { method: "GET", url: funding + reference }, response,
      }, 201);
    }
    verifyResponse(await request(reference), pending, reference);
    verifyResponse(await request(reference), pending, reference);
  }
  for (const [index, { reference, status, terminal }] of scenarios.entries()) {
    await admin("PUT", "/__admin/scenarios/" + reference + "/state", { state: status }, 200);
    verifyResponse(await request(reference), terminal, reference);
    verifyResponse(await request(reference), terminal, reference);
    for (const [otherIndex, other] of scenarios.entries()) {
      if (otherIndex !== index) {
        verifyResponse(await request(other.reference), otherIndex < index ? other.terminal : other.pending, other.reference);
      }
    }
  }
}

const platform = "linux/amd64";
const digest = /^sha256:[a-f0-9]{64}$/;

function readPaymentImage(run, image) {
  const id = run(["image", "inspect", "--format", "{{.Id}}", image]);
  assert.match(id, digest, "PAYMENT_IMAGE_ID");
  const content = JSON.parse(run(["image", "inspect", "--platform", platform, "--format", "{{json .}}", id]));
  assert.equal(content.Os, "linux", "PAYMENT_IMAGE_OS");
  assert.equal(content.Architecture, "amd64", "PAYMENT_IMAGE_ARCH");
  assert.match(content.Descriptor?.digest ?? "", digest, "PAYMENT_IMAGE_MANIFEST");
  return { id, content, manifest: content.Descriptor.digest };
}

// Native lifetime stays bounded even if the host process is killed.
export function paymentFixtureSpec(candidate, token) {
  assert.match(candidate.id, digest, "PAYMENT_IMAGE_ID");
  assert.match(candidate.manifest, digest, "PAYMENT_IMAGE_MANIFEST");
  assert.match(token, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/, "PAYMENT_FIXTURE_TOKEN");
  const { Entrypoint, Cmd } = candidate.content.Config;
  assert.ok(Array.isArray(Entrypoint) && Entrypoint.length && Entrypoint.every(value => typeof value === "string" && value.length), "PAYMENT_IMAGE_ENTRYPOINT");
  assert.ok(Cmd === undefined || Cmd === null || Array.isArray(Cmd) && Cmd.every(value => typeof value === "string"), "PAYMENT_IMAGE_COMMAND");
  const name = "bthwani-payment-proof-" + token;
  const label = "com.bthwani.smoke-run";
  const command = ["timeout", "-s", "TERM", "-k", "10", "600", ...Entrypoint, ...(Cmd ?? [])];
  return {
    name, label, token, manifest: candidate.manifest, imageId: candidate.id, command,
    launch: ["run", "--rm", "-d", "--pull", "never", "--platform", platform, "--name", name,
      "--label", label + "=" + token, "--network", "none", "--cap-drop", "ALL",
      "--security-opt", "no-new-privileges", "--entrypoint", "/bin/busybox", candidate.id, ...command],
  };
}

export function verifyPaymentFixture(actual, spec, id) {
  assert.match(id, /^[a-f0-9]{64}$/, "PAYMENT_CONTAINER_ID");
  assert.equal(actual.Id, id, "PAYMENT_CONTAINER_IDENTITY");
  assert.equal(actual.Name, "/" + spec.name, "PAYMENT_CONTAINER_NAME");
  assert.equal(actual.Config.Labels[spec.label], spec.token, "PAYMENT_CLEANUP_OWNER");
  assert.equal(actual.Config.Image, spec.imageId, "PAYMENT_CONTAINER_IMAGE");
  assert.equal(actual.ImageManifestDescriptor?.digest, spec.manifest, "PAYMENT_CONTAINER_MANIFEST");
  assert.equal(actual.HostConfig.AutoRemove, true, "PAYMENT_AUTOREMOVE");
  assert.equal(actual.HostConfig.NetworkMode, "none", "PAYMENT_NETWORK");
  assert.equal(Object.keys(actual.HostConfig.PortBindings ?? {}).length, 0, "PAYMENT_PORTS");
  assert.equal(actual.Mounts.length, 0, "PAYMENT_MOUNTS");
  assert.deepEqual(actual.HostConfig.CapDrop, ["ALL"], "PAYMENT_CAPABILITIES");
  assert.ok(actual.HostConfig.SecurityOpt.includes("no-new-privileges"), "PAYMENT_PRIVILEGES");
  assert.equal(actual.Config.User, "1000:1000", "PAYMENT_CONTAINER_USER");
  assert.equal(actual.Path, "/bin/busybox", "PAYMENT_CONTAINER_ENTRYPOINT");
  assert.deepEqual(actual.Args, spec.command, "PAYMENT_CONTAINER_EXPIRY");
}

async function runDockerSmoke() {
  const context = "bthwani-lenovo";
  assert.notEqual(process.env.GITHUB_ACTIONS, "true", "PAYMENT_LOCAL_ONLY");
  assert.equal(docker(["context", "inspect", context, "--format", "{{.Endpoints.docker.Host}}"]),
    "ssh://bthwani-docker", "PAYMENT_DOCKER_CONTEXT");
  assert.equal(process.argv.length, 2, "PAYMENT_LOCAL_FIXTURE_ONLY");
  const image = "bthwani/payment-mock:dev";
  const proof = capturePaymentProof();
  const run = args => docker(["--context", context, ...args]);
  const candidate = readPaymentImage(run, image);
  const base = readPaymentImage(run, proof.base);
  verifyPaymentImage(candidate.content, base.content);
  const spec = paymentFixtureSpec(candidate, randomUUID());
  const containers = () => run(["container", "ls", "-aq", "--no-trunc", "--filter", "name=^/" + spec.name + "$"]);
  const inspect = id => JSON.parse(run(["container", "inspect", "--format", "{{json .}}", id]));
  assert.equal(containers(), "", "PAYMENT_CONTAINER_ALREADY_EXISTS");
  const failures = [];
  try {
    const container = run(spec.launch);
    assert.equal(containers(), container, "PAYMENT_CONTAINER_IDENTITY");
    verifyPaymentFixture(inspect(container), spec, container);
    assert.equal(run(["exec", container, "id", "-u"]), "1000", "PAYMENT_CONTAINER_USER");
    const names = run(["exec", container, "ls", "-1A", "/home/wiremock/mappings"]).split(/\r?\n/).sort();
    assert.deepEqual(names, [...proof.mappings.keys()].map(path => path.slice("mappings/".length)).sort(),
      "PAYMENT_IMAGE_MAPPING_NAMES");
    const mappingPaths = [...proof.mappings.keys()].map(path => "/home/wiremock/" + path);
    const expectedHashes = [...proof.mappings].map(([path, bytes]) =>
      createHash("sha256").update(bytes).digest("hex") + "  /home/wiremock/" + path).sort();
    assert.deepEqual(run(["exec", container, "sha256sum", ...mappingPaths]).split(/\r?\n/).sort(),
      expectedHashes, "PAYMENT_IMAGE_MAPPING_BYTES");
    const curl = (args, timeout) => execute("docker", ["--context", context, "exec", container, "curl", ...args],
      { encoding: "buffer", windowsHide: true, timeout, maxBuffer: 256 * 1024 });
    const request = (reference, timeout, method) => requestWithCurl(curl, 8080, reference, timeout, method);
    await verifyRequests(request, proof.cases);
    for (const reference of [accepted, "cash-in-captain-accepted-01", "receipt-merchant-paid-01", "receipt-refund-paid-01", "statement-matched-01"]) {
      assert.equal((await request(reference, 6000, "POST")).status, 404, "PAYMENT_MUTATION_ADMITTED");
      verifyResponse(await request(reference), proof.cases.get(reference), reference);
    }
    // Administrative requests are constructed here, after verifying the owned
    // disposable container. Never expose this authority to serving callers.
    const admin = async (method, path, document, expected) => {
      const { stdout } = await curl(["--disable", "--noproxy", "*", "--silent", "--show-error",
        "--fail", "--max-time", "6", "--request", method, "--header", "Content-Type: application/json",
        "--data-binary", JSON.stringify(document), "--output", "/dev/null", "--write-out", "%{http_code}",
        "http://" + loopback + ":8080" + path], 21000);
      assert.equal(stdout.toString("ascii"), String(expected), "PAYMENT_SCENARIO_ADMIN " + path);
    };
    await verifyStatefulFunding(request, admin, proof.cases);
  } catch (error) {
    failures.push(error);
  }
  try {
    const owned = containers();
    if (owned) {
      // Native expiry may win the inspect/removal race. Only verified absence
      // resolves it; identity or isolation mismatches must never permit removal.
      let actual;
      try { actual = inspect(owned); }
      catch (error) { if (containers()) throw error; }
      if (actual) {
        verifyPaymentFixture(actual, spec, owned);
        try { run(["container", "rm", "-f", owned]); }
        catch (error) { if (containers()) throw error; }
      }
    }
    assert.equal(containers(), "", "PAYMENT_CONTAINER_RETAINED");
  } catch (error) {
    failures.push(error);
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, "PAYMENT_PROOF_AND_CLEANUP_FAILED");
  proof.verifyCurrent();
  const observed = readPaymentImage(run, image);
  assert.equal(observed.id, candidate.id, "PAYMENT_IMAGE_CHANGED");
  assert.equal(observed.manifest, candidate.manifest, "PAYMENT_MANIFEST_CHANGED");
  console.log("PAYMENT_MOCK_DOCKER_SMOKE_PASS image=" + candidate.id + " manifest=" + candidate.manifest +
    " source=local-worktree mappings=verified base=" + proof.base +
    " network=none ports=none mounts=none expiry=600 cases=" + proof.cases.size +
    " cash_in=" + fixtureGroups[0][1] + " receipts=" + fixtureGroups[1][1] + " statements=" + fixtureGroups[2][1] +
    " mutation_denied=true missing=404 connected_timeout=true recovery=true stateful=" + scenarioSources.length + " independent_refs=true");
}

if (import.meta.main) await runDockerSmoke();
