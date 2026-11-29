// Disposable synthetic provider contract probe. Never target a shared Compose
// service, follow a redirect, or treat a transport failure as a provider deadline.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { get } from "node:http";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const loopback = "127.0.0.1";
const root = fileURLToPath(new URL("./", import.meta.url));
const funding = "/sandbox/v1/funding/";
const accepted = "cash-in-accepted-01";
const delayed = "cash-in-delayed-01";
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const initialMetadata = ["content-type", "cache-control", "content-encoding", "location"];

function receiveRepresentation(response, chunks, started) {
  assert.ok(response.complete, "PAYMENT_RESPONSE_INCOMPLETE");
  const headers = response.headersDistinct;
  const trailers = response.trailersDistinct;
  for (const name of initialMetadata) {
    assert.equal(trailers[name], undefined, "PAYMENT_TRAILER " + name);
  }
  assert.equal(headers["content-encoding"], undefined, "PAYMENT_ENCODING");
  let body;
  try {
    body = utf8.decode(Buffer.concat(chunks));
  } catch (cause) {
    throw new Error("PAYMENT_RESPONSE_UTF8", { cause });
  }
  return { status: response.statusCode, headers, body, elapsed: performance.now() - started };
}

export async function requestFunding(port, reference, timeout = 6000) {
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535, "PAYMENT_PORT_INVALID");
  assert.match(reference, /^[a-z0-9-]+$/, "PAYMENT_REFERENCE_INVALID");
  return new Promise((resolve, reject) => {
    const started = performance.now();
    let connected = false;
    let receiving = false;
    let timer;
    function fail(error) {
      clearTimeout(timer);
      reject(error);
    }
    const request = get({
      hostname: loopback, port, path: funding + reference, family: 4, agent: false,
      headers: { "Accept-Encoding": "identity" }
    }, response => {
      receiving = true;
      const chunks = [];
      let length = 0;
      response.on("data", chunk => {
        length += chunk.length;
        if (length > 64 * 1024) {
          request.destroy(new Error("PAYMENT_RESPONSE_TOO_LARGE"));
        } else {
          chunks.push(chunk);
        }
      });
      response.on("error", fail);
      response.on("end", () => {
        clearTimeout(timer);
        try {
          resolve(receiveRepresentation(response, chunks, started));
        } catch (error) {
          reject(error);
        }
      });
    });
    request.on("socket", socket => {
      if (socket.connecting) socket.once("connect", () => { connected = true; });
      else connected = socket.remoteAddress === loopback;
    });
    request.on("error", fail);
    timer = setTimeout(() => {
      const code = connected && !receiving ? "PAYMENT_CONNECTED_TIMEOUT" : "PAYMENT_REQUEST_TIMEOUT";
      const error = Object.assign(new Error(code), { code });
      fail(error);
      request.destroy(error);
    }, timeout);
  });
}

function fixtureCases() {
  const directory = join(root, "mappings");
  const cases = readdirSync(directory).filter(file => file.endsWith(".json")).sort().map(file => {
    const mapping = JSON.parse(readFileSync(join(directory, file), "utf8"));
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

async function waitForProvider(port) {
  const deadline = performance.now() + 30000;
  for (;;) {
    try {
      return await requestFunding(port, accepted, 2000);
    } catch (error) {
      if (performance.now() >= deadline ||
          !["ECONNREFUSED", "ECONNRESET", "PAYMENT_REQUEST_TIMEOUT", "PAYMENT_CONNECTED_TIMEOUT"].includes(error.code)) {
        throw error;
      }
      await sleep(250);
    }
  }
}

export async function verifyProvider(port) {
  const cases = fixtureCases();
  verifyResponse(await waitForProvider(port), cases.get(accepted), accepted);
  for (const [reference, expected] of cases) {
    if (reference !== accepted) verifyResponse(await requestFunding(port, reference), expected, reference);
  }
  const missing = await requestFunding(port, "cash-in-not-configured");
  assert.equal(missing.status, 404, "PAYMENT_MISSING_STATUS");
  assert.equal(missing.headers.location, undefined, "PAYMENT_MISSING_REDIRECT");
  await assert.rejects(requestFunding(port, delayed, 1000), { code: "PAYMENT_CONNECTED_TIMEOUT" });
  verifyResponse(await requestFunding(port, accepted), cases.get(accepted), accepted);
}

function docker(args, timeout = 30000, input) {
  return execFileSync("docker", args, { encoding: "utf8", windowsHide: true, timeout, input }).trim();
}

function committedProviderSource() {
  const git = args => execFileSync("git", ["-C", root, ...args], { windowsHide: true, timeout: 10000 });
  const revision = git(["rev-parse", "--verify", "HEAD"]).toString("utf8").trim();
  assert.match(revision, /^[a-f0-9]{40}$/, "PAYMENT_SOURCE_REVISION");
  if (process.env.GITHUB_ACTIONS === "true") {
    assert.equal(revision, process.env.GITHUB_SHA, "PAYMENT_CI_SOURCE_REVISION");
  }
  assert.equal(git(["status", "--porcelain", "--untracked-files=all", "--", "."]).toString("utf8").trim(),
    "", "PAYMENT_SOURCE_DIRTY");
  assert.equal(git(["ls-files", "--others", "--ignored", "--exclude-standard", "--", "mappings"]).toString("utf8").trim(),
    "", "PAYMENT_SOURCE_IGNORED_FIXTURE");
  const archive = git(["archive", "--format=tar", revision + ":tests/infra/payment-mock"]);
  return { revision, archive };
}

async function runDockerSmoke() {
  const context = docker(["context", "show"]);
  const endpoint = docker(["context", "inspect", context, "--format", "{{.Endpoints.docker.Host}}"]);
  assert.match(endpoint, /^(unix:\/\/\/|npipe:\/\/\/\/\.\/pipe\/)/, "PAYMENT_DOCKER_MUST_BE_LOCAL");
  const { revision, archive } = committedProviderSource();
  const run = (args, timeout, input) => docker(["--context", context, ...args], timeout, input);
  const token = randomUUID();
  const name = "bthwani-payment-mock-ci-" + token;
  const image = "bthwani-payment-mock-ci:" + token;
  const label = "com.bthwani.smoke-run";
  const containers = () => run(["container", "ls", "-aq", "--no-trunc", "--filter", "name=^/" + name + "$"]);
  const images = () => run(["image", "ls", "-q", "--no-trunc", "--filter", "reference=" + image]);
  assert.equal(containers(), "", "PAYMENT_CONTAINER_ALREADY_EXISTS");
  assert.equal(images(), "", "PAYMENT_IMAGE_ALREADY_EXISTS");
  try {
    run(["build", "--build-arg", "BTHWANI_BUILD_SHA=" + revision, "--tag", image, "-"], 180000, archive);
    const imageId = run(["image", "inspect", "--format", "{{.Id}}", image]);
    assert.match(imageId, /^sha256:[a-f0-9]{64}$/, "PAYMENT_IMAGE_ID");
    const labels = JSON.parse(run(["image", "inspect", "--format", "{{json .Config.Labels}}", imageId]));
    assert.equal(labels["org.opencontainers.image.revision"], revision, "PAYMENT_IMAGE_REVISION");
    assert.equal(labels["com.bthwani.source-sha"], revision, "PAYMENT_IMAGE_SOURCE");
    const container = run(["run", "--rm", "-d", "--name", name, "--label", label + "=" + token,
      "--publish", loopback + "::8080", image]);
    assert.match(container, /^[a-f0-9]{64}$/, "PAYMENT_CONTAINER_ID");
    assert.equal(containers(), container, "PAYMENT_CONTAINER_IDENTITY");
    assert.equal(run(["container", "inspect", "--format", "{{.Image}}", container]), imageId, "PAYMENT_CONTAINER_IMAGE");
    assert.equal(run(["exec", container, "id", "-u"]), "1000", "PAYMENT_CONTAINER_USER");
    const binding = run(["port", container, "8080/tcp"]);
    const port = /^127\.0\.0\.1:(\d+)$/.exec(binding);
    assert.ok(port, "PAYMENT_CONTAINER_LOOPBACK");
    await verifyProvider(Number(port[1]));
  } finally {
    // Read back exact ownership even if a native operation timed out; never
    // replay a launch or remove shared services/images by a broad selector.
    const owned = containers();
    if (owned) {
      assert.match(owned, /^[a-f0-9]{64}$/, "PAYMENT_CLEANUP_CONTAINER_ID");
      const labels = JSON.parse(run(["container", "inspect", "--format", "{{json .Config.Labels}}", owned]));
      assert.equal(labels[label], token, "PAYMENT_CLEANUP_OWNER");
      run(["container", "rm", "-f", owned]);
    }
    assert.equal(containers(), "", "PAYMENT_CONTAINER_RETAINED");
    if (images()) run(["image", "rm", "--no-prune", image]);
    assert.equal(images(), "", "PAYMENT_IMAGE_RETAINED");
  }
  console.log("PAYMENT_MOCK_DOCKER_SMOKE_PASS local_only=true synthetic_only=true cases=9 missing=404 connected_timeout=true recovery=true");
}

if (import.meta.main) await runDockerSmoke();
