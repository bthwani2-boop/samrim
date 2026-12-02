// Disposable synthetic provider contract probe. Never target a shared Compose
// service, follow a redirect, or treat a transport failure as a provider deadline.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const loopback = "127.0.0.1";
const root = fileURLToPath(new URL("./", import.meta.url));
const funding = "/sandbox/v1/funding/";
const accepted = "cash-in-accepted-01";
const delayed = "cash-in-delayed-01";
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const initialMetadata = ["content-type", "cache-control", "content-encoding", "location"];

const execute = promisify(execFile);

// Use native curl for both local test fixtures and the isolated Docker probe.
// It owns HTTP framing, connection state and transfer decoding.
async function requestWithCurl(run, port, reference, timeout = 6000) {
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535, "PAYMENT_PORT_INVALID");
  assert.match(reference, /^[a-z0-9-]+$/, "PAYMENT_REFERENCE_INVALID");
  const args = [
    "--disable", "--noproxy", "*", "--http1.1", "--silent",
    "--max-time", String(timeout / 1000), "--max-filesize", "65536",
    "--header", "Accept-Encoding: identity", "--dump-header", "-",
    "--write-out", "%{stderr}%{json}",
    "http://" + loopback + ":" + port + funding + reference,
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
    headers[name].push(field[2].trimEnd());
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
  if (!mappings) {
    const directory = join(root, "mappings");
    mappings = readdirSync(directory).filter(file => file.endsWith(".json")).sort()
      .map(file => JSON.parse(readFileSync(join(directory, file), "utf8")));
  }
  const cases = mappings.map(mapping => {
    const reference = mapping.response.jsonBody.reference;
    assert.equal(mapping.request.url, funding + reference, "PAYMENT_FIXTURE_PATH");
    assert.equal(mapping.request.method, "GET", "PAYMENT_FIXTURE_METHOD");
    return [reference, mapping.response];
  });
  const result = new Map(cases);
  assert.equal(cases.length, 9, "PAYMENT_FIXTURE_COUNT");
  assert.equal(result.size, cases.length, "PAYMENT_FIXTURE_DUPLICATE");
  assert.ok(result.has(accepted) && result.has(delayed), "PAYMENT_FIXTURE_MISSING");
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
  verifyFixtureBody(actual.body, expected.jsonBody, reference);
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

async function verifyRequests(request, cases = fixtureCases()) {
  verifyResponse(await waitForProvider(request), cases.get(accepted), accepted);
  for (const [reference, expected] of cases) {
    if (reference !== accepted) verifyResponse(await request(reference), expected, reference);
  }
  const missing = await request("cash-in-not-configured");
  assert.equal(missing.status, 404, "PAYMENT_MISSING_STATUS");
  assert.equal(missing.headers.location, undefined, "PAYMENT_MISSING_REDIRECT");
  await assert.rejects(request(delayed, 1000), { code: "PAYMENT_CONNECTED_TIMEOUT" });
  verifyResponse(await request(accepted), cases.get(accepted), accepted);
}

export function verifyProvider(port) { return verifyRequests((reference, timeout) => requestFunding(port, reference, timeout)); }

function docker(args, timeout = 30000) {
  return execFileSync("docker", args, { encoding: "utf8", windowsHide: true, timeout }).trim();
}

// The image inputs and executing proof have separate immutable identities.
// Unrelated repository commits cannot invalidate this fixture's evidence.
export function capturePaymentProof(directory, revision) {
  assert.match(revision, /^[a-f0-9]{40}$/, "PAYMENT_IMAGE_REVISION");
  const git = args => execFileSync("git", ["-C", directory, ...args],
    { encoding: "utf8", windowsHide: true, timeout: 10000 }).trim();
  const head = git(["rev-parse", "--verify", "HEAD"]);
  const prefix = git(["rev-parse", "--show-prefix"]);
  assert.ok(prefix.endsWith("/"), "PAYMENT_PROOF_DIRECTORY");
  const scope = [".", ":(top).node-version"];
  const buildInputs = ["Dockerfile", ".dockerignore", "mappings"];
  assert.equal(git(["diff", "--name-only", revision, head, "--", ...buildInputs]), "",
    "PAYMENT_BUILD_INPUTS_CHANGED");
  const tree = git(["rev-parse", "--verify", head + ":" + prefix.slice(0, -1)]);
  assert.match(tree, /^[a-f0-9]{40}$/, "PAYMENT_PROOF_TREE");
  assert.equal(git(["show", head + ":.node-version"]), process.versions.node, "PAYMENT_NODE_VERSION");
  function verifyCurrent() {
    const current = git(["rev-parse", "--verify", "HEAD"]);
    assert.equal(git(["diff", "--name-only", head, current, "--", ...scope]), "",
      "PAYMENT_PROOF_INPUTS_CHANGED");
    assert.equal(git(["status", "--porcelain", "--untracked-files=all", "--", ...scope]), "",
      "PAYMENT_PROOF_INPUTS_DIRTY");
    assert.equal(git(["ls-files", "--others", "--ignored", "--exclude-standard", "--", "mappings"]), "",
      "PAYMENT_IGNORED_FIXTURE");
    return current;
  }
  verifyCurrent();
  // Read the expected responses from the immutable admitted tree, not from
  // mutable mappings that another writer could change during the requests.
  const paths = git(["ls-tree", "-r", "-z", "--name-only", head, "--", "mappings"]).split("\0").filter(Boolean);
  const mappings = paths.map(path => {
    assert.match(path, /^mappings\/cash-in-[a-z0-9-]+\.json$/, "PAYMENT_FIXTURE_PATH");
    return JSON.parse(git(["show", head + ":" + prefix + path]));
  });
  return { head, tree, cases: fixtureCases(mappings), verifyCurrent };
}

async function runDockerSmoke() {
  const context = "bthwani-lenovo";
  assert.notEqual(process.env.GITHUB_ACTIONS, "true", "PAYMENT_LOCAL_ONLY");
  assert.equal(docker(["context", "inspect", context, "--format", "{{.Endpoints.docker.Host}}"]),
    "ssh://bthwani-docker", "PAYMENT_DOCKER_CONTEXT");
  const [flag, image, ...extra] = process.argv.slice(2);
  assert.ok(flag === "--image" && extra.length === 0 &&
    /^bthwani\/payment-mock:[a-f0-9]{40}$/.test(image ?? ""), "PAYMENT_EXACT_IMAGE_REQUIRED");
  const revision = image.split(":")[1];
  const proof = capturePaymentProof(root, revision);
  const run = args => docker(["--context", context, ...args]);
  const imageId = run(["image", "inspect", "--format", "{{.Id}}", image]);
  assert.match(imageId, /^sha256:[a-f0-9]{64}$/, "PAYMENT_IMAGE_ID");
  const labels = JSON.parse(run(["image", "inspect", "--format", "{{json .Config.Labels}}", imageId]));
  assert.equal(labels["org.opencontainers.image.revision"], revision, "PAYMENT_IMAGE_REVISION");
  assert.equal(labels["com.bthwani.source-sha"], revision, "PAYMENT_IMAGE_SOURCE");
  const token = randomUUID();
  const name = "bthwani-payment-proof-" + token;
  const label = "com.bthwani.smoke-run";
  const containers = () => run(["container", "ls", "-aq", "--no-trunc", "--filter", "name=^/" + name + "$"]);
  assert.equal(containers(), "", "PAYMENT_CONTAINER_ALREADY_EXISTS");
  try {
    const container = run(["run", "--rm", "-d", "--pull", "never", "--name", name,
      "--label", label + "=" + token, "--network", "none", "--cap-drop", "ALL",
      "--security-opt", "no-new-privileges", imageId]);
    assert.match(container, /^[a-f0-9]{64}$/, "PAYMENT_CONTAINER_ID");
    assert.equal(containers(), container, "PAYMENT_CONTAINER_IDENTITY");
    const actual = JSON.parse(run(["container", "inspect", "--format", "{{json .}}", container]));
    assert.equal(actual.Image, imageId, "PAYMENT_CONTAINER_IMAGE");
    assert.equal(actual.HostConfig.NetworkMode, "none", "PAYMENT_NETWORK");
    assert.equal(Object.keys(actual.HostConfig.PortBindings ?? {}).length, 0, "PAYMENT_PORTS");
    assert.equal(actual.Mounts.length, 0, "PAYMENT_MOUNTS");
    assert.equal(run(["exec", container, "id", "-u"]), "1000", "PAYMENT_CONTAINER_USER");
    const curl = (args, timeout) => execute("docker", ["--context", context, "exec", container, "curl", ...args],
      { encoding: "buffer", windowsHide: true, timeout, maxBuffer: 256 * 1024 });
    await verifyRequests((reference, timeout) => requestWithCurl(curl, 8080, reference, timeout), proof.cases);
  } finally {
    const owned = containers();
    if (owned) {
      assert.match(owned, /^[a-f0-9]{64}$/, "PAYMENT_CLEANUP_CONTAINER_ID");
      const labels = JSON.parse(run(["container", "inspect", "--format", "{{json .Config.Labels}}", owned]));
      assert.equal(labels[label], token, "PAYMENT_CLEANUP_OWNER");
      run(["container", "rm", "-f", owned]);
    }
    assert.equal(containers(), "", "PAYMENT_CONTAINER_RETAINED");
  }
  const observed = proof.verifyCurrent();
  assert.equal(run(["image", "inspect", "--format", "{{.Id}}", image]), imageId, "PAYMENT_IMAGE_CHANGED");
  console.log("PAYMENT_MOCK_DOCKER_SMOKE_PASS image=" + imageId +
    " proof_tree=" + proof.tree + " candidate=" + proof.head + " observed=" + observed +
    " network=none ports=none mounts=none cases=9 missing=404 connected_timeout=true recovery=true");
}

if (import.meta.main) await runDockerSmoke();
