#!/usr/bin/env node
// Native Node test execution and one atomic, non-overwriting LCOV publisher.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { linkSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join, posix, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readVerifiedFile, samePath } from "../security/verify-secrets.mjs";
import { captureSourceSnapshot } from "./source-snapshot.mjs";
import { discoverNodeSourceTests, discoverWindowsPlatformTests, discoverWorkspaceTestSuites } from "./source-test-discovery.mjs";

const repositoryRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const maxReportBytes = 128 * 1024 * 1024;
const nodeOptions = ["--experimental-transform-types", "--import", "./tools/dev/ts-resolver.mjs"];
const requiredSources = [
  "tools/mobile/verify-app-identity.mjs",
  "tools/mobile/define-bthwani-expo-app.cjs",
  "packages/design-system/src/semantics/themes.ts",
];

// Admit the native final outcome and real execution of every expected file.
// File-level successes alone cannot certify a run with a failed or cancelled test.
export default async function* requireExecutedTests(source) {
  const canonical = file => process.platform === "win32" ? resolve(file).toLowerCase() : resolve(file);
  const expected = new Set(JSON.parse(process.env.BTHWANI_NATIVE_TEST_FILES).map(canonical));
  const executed = new Set();
  let passed = 0;
  let permittedSkips = 0;
  let rejection;
  let summary;
  for await (const { type, data } of source) {
    if (type === "test:summary" && data.file === undefined) {
      if (summary) throw new Error("NATIVE_NODE_TEST_DUPLICATE_SUMMARY");
      summary = data;
      continue;
    }
    if (type === "test:interrupted") {
      rejection ??= "NATIVE_NODE_TEST_INTERRUPTED";
      continue;
    }
    if (type !== "test:pass" && type !== "test:fail") continue;
    if (type === "test:fail") rejection ??= "NATIVE_NODE_TEST_FAILED " + data.name;
    if (!data.entryFile) continue;
    const file = canonical(data.entryFile);
    if (!expected.has(file)) rejection ??= "NATIVE_NODE_TEST_UNEXPECTED_FILE " + file;
    if (data.todo) rejection ??= "NATIVE_NODE_TEST_TODO " + data.name;
    if (data.skip) {
      const windowsOnly = process.platform !== "win32" &&
        file === canonical("tools/security/verify-secrets.test.mjs") &&
        data.name === "native Windows 8.3 spelling admits the same regular file without relaxing link safety";
      if (windowsOnly) permittedSkips++;
      else rejection ??= "NATIVE_NODE_TEST_SKIPPED " + data.name;
      continue;
    }
    if (type === "test:pass" && !data.todo && data.details.type === "test") {
      executed.add(file);
      passed++;
    }
  }
  if (rejection) throw new Error(rejection);
  if (!summary) throw new Error("NATIVE_NODE_TEST_SUMMARY_MISSING");
  if (!summary.success || summary.counts.failed || summary.counts.cancelled || summary.counts.todo)
    throw new Error("NATIVE_NODE_TEST_SUMMARY_FAILED");
  if (executed.size !== expected.size || !passed || passed !== summary.counts.passed ||
    permittedSkips !== summary.counts.skipped) throw new Error("NATIVE_NODE_TEST_EXECUTION_INCOMPLETE");
  yield "NATIVE_NODE_TEST_SUMMARY files=" + executed.size + " tests=" + passed + "\n";
}

function nativeTests(root, files, concurrency, measure = false) {
  assert.ok(files.length, "No admitted source tests");

  // Each native runner owns its measurement and test context. Nested
  // disposable repositories must not contribute source maps to the enclosing
  // runner. Measured runs create their own native coverage directory.
  const inheritedRunnerSettings = new Set([
    "NODE_OPTIONS", "NODE_V8_COVERAGE", "NODE_TEST_CONTEXT",
    "NODE_TEST_REPORTER", "BTHWANI_NATIVE_TEST_FILES",
  ]);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !inheritedRunnerSettings.has(key.toUpperCase())));
  env.BTHWANI_NATIVE_TEST_FILES = JSON.stringify(files);

  const destination = measure ? "stderr" : "stdout";
  const args = [
    ...nodeOptions, "--test-isolation=process", "--test-concurrency=" + concurrency,
    "--test-reporter=spec", "--test-reporter-destination=" + destination,
    "--test-reporter=" + import.meta.url, "--test-reporter-destination=" + destination,
  ];
  if (measure) args.push("--experimental-test-coverage", "--test-reporter=lcov", "--test-reporter-destination=stdout");
  args.push("--test", ...files);

  // Both native exit status and reporter admission are mandatory; partial
  // LCOV output is never accepted as evidence of a successful execution.
  // Node auto-copies NODE_V8_COVERAGE from process.env even when omitted
  // from options.env. An empty value is also invalid for native coverage
  // setup. Clear only for the synchronous spawn and restore on every exit.
  const inheritedCoverage = process.env.NODE_V8_COVERAGE;
  let result;
  try {
    delete process.env.NODE_V8_COVERAGE;
    result = spawnSync(process.execPath, args, {
      cwd: root, env, stdio: measure ? ["ignore", "pipe", "inherit"] : "inherit",
      maxBuffer: maxReportBytes,
    });
  } finally {
    if (inheritedCoverage !== undefined) process.env.NODE_V8_COVERAGE = inheritedCoverage;
  }
  if (result.error) throw result.error;
  assert.equal(result.status, 0, "Actual source test suite must pass");
  return measure ? result.stdout.toString("utf8") : undefined;
}

function candidate(root, select) {
  const snapshot = captureSourceSnapshot(root);
  assert.ok(!snapshot.unsafeTracked && !snapshot.unsafeUntracked, "TEST_SOURCE_ADMISSION_FAILED");
  const suites = discoverWorkspaceTestSuites(root, snapshot.files);
  const files = select(suites);
  assert.ok(files.length, "No admitted source tests");
  return { snapshot, suites, files };
}

function checkCandidate(root, before, select) {
  assert.deepEqual(candidate(root, select), before, "TEST_SOURCE_CHANGED_DURING_EXECUTION");
}

function testSuite(root, select, concurrency) {
  const before = candidate(root, select);
  nativeTests(root, before.files, concurrency);
  checkCandidate(root, before, select);
  console.log("NATIVE_NODE_TEST_EXECUTION_PASS files=" + before.files.length);
  return before.files.length;
}

function projectInventory(root, cwd, suites) {
  const folder = resolve(cwd);
  const project = relative(root, folder).replaceAll("\\", "/");
  assert.match(project, /^(apps|packages|services)\/[a-zA-Z0-9_-]+$/, "Run --project from a workspace project root");
  return discoverNodeSourceTests(root, folder, suites);
}

function directoryIdentity(root, directory) {
  const entry = lstatSync(directory, { bigint: true });
  const expected = join(realpathSync.native(root), relative(root, directory));
  assert.ok(entry.isDirectory() && !entry.isSymbolicLink() &&
    samePath(expected, realpathSync.native(directory)), "COVERAGE_DIRECTORY_UNSAFE " + directory);
  return { dev: entry.dev, ino: entry.ino };
}

function removeOwned(file, original) {
  const current = lstatSync(file, { bigint: true });
  assert.ok(current.isFile() && !current.isSymbolicLink() &&
    current.dev === original.dev && current.ino === original.ino,
  "COVERAGE_ENTRY_CHANGED " + file);
  unlinkSync(file);
}

function withPublication(root, operation) {
  const coverage = join(root, "coverage");
  const report = join(coverage, "lcov.info");
  const reservation = join(coverage, ".lcov-running");
  const ownerFile = join(reservation, "owner.json");
  const pendingReport = join(reservation, "lcov.info");
  mkdirSync(coverage, { recursive: true });
  const parent = directoryIdentity(root, coverage);
  try {
    mkdirSync(reservation);
  } catch (error) {
    if (error.code === "EEXIST") throw new Error("COVERAGE_WRITER_BUSY: existing reservation " + reservation);
    throw error;
  }
  const identity = directoryIdentity(root, reservation);
  const checkDirectories = () => {
    assert.deepEqual(directoryIdentity(root, coverage), parent, "COVERAGE_DIRECTORY_CHANGED");
    assert.deepEqual(directoryIdentity(root, reservation), identity, "COVERAGE_RESERVATION_CHANGED");
  };
  let marker;
  let pending;
  let published;
  const withdraw = error => {
    // Withdraw once while the reservation is still held, and only if the
    // destination is still the file this invocation created.
    const original = published;
    published = undefined;
    if (!original) return error;
    try {
      checkDirectories();
      removeOwned(report, original);
    } catch (rollbackError) {
      return new AggregateError([error, rollbackError], "COVERAGE_PUBLICATION_ROLLBACK_FAILED");
    }
    return error;
  };
  let outcome;
  try {
    writeFileSync(ownerFile, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }) + "\n", { flag: "wx" });
    marker = lstatSync(ownerFile, { bigint: true });
    checkDirectories();
    const previous = lstatSync(report, { bigint: true, throwIfNoEntry: false });
    if (previous) {
      assert.ok(previous.isFile() && !previous.isSymbolicLink() && previous.nlink === 1n, "COVERAGE_REPORT_UNSAFE " + report);
      removeOwned(report, previous);
    }

    const { bytes, verify, result } = operation();
    checkDirectories();
    verify();
    assert.deepEqual(readdirSync(reservation), ["owner.json"], "COVERAGE_RESERVATION_CONTENT_CHANGED");
    writeFileSync(pendingReport, bytes, { flag: "wx" });
    pending = lstatSync(pendingReport, { bigint: true });
    checkDirectories();
    const prepared = readVerifiedFile(pendingReport, maxReportBytes);
    assert.ok(prepared.stat.dev === pending.dev && prepared.stat.ino === pending.ino &&
      prepared.bytes.equals(bytes), "COVERAGE_PENDING_CHANGED");
    // Atomic create-if-absent on the same filesystem, never replace another writer.
    try {
      linkSync(pendingReport, report);
    } catch (error) {
      if (error.code === "EEXIST") throw new Error("COVERAGE_REPORT_CONFLICT: unexpected publication");
      throw error;
    }
    published = pending;
    removeOwned(pendingReport, pending);
    pending = undefined;
    const readback = readVerifiedFile(report, maxReportBytes);
    assert.ok(readback.stat.dev === published.dev && readback.stat.ino === published.ino &&
      readback.bytes.equals(bytes), "COVERAGE_REPORT_CHANGED");
    outcome = { result };
  } catch (error) {
    outcome = { error: withdraw(error) };
  }
  // Release the reservation only after the outcome is known and any failed
  // publication has been withdrawn. Never recursively delete unknown entries.
  try {
    checkDirectories();
    if (pending) removeOwned(pendingReport, pending);
    if (marker) removeOwned(ownerFile, marker);
    rmdirSync(reservation);
  } catch (error) {
    const cleanupError = withdraw(error);
    if ("error" in outcome) {
      throw new AggregateError([outcome.error, cleanupError], "COVERAGE_PUBLICATION_AND_CLEANUP_FAILED");
    }
    throw cleanupError;
  }
  if ("error" in outcome) throw outcome.error;
  return outcome.result;
}

// The Cloud scanner owns analysis and coverage scope. Preserve its separate
// coverage-only exclusions without removing those sources from static analysis,
// native test discovery or source admission.
function sonarScope(root) {
  const lines = readVerifiedFile(join(root, "sonar-project.properties"), 1024 * 1024).bytes.toString("utf8").split(/\r?\n/);
  function patterns(property, required) {
    const key = property + "=";
    const matches = lines.filter(line => line.startsWith(key));
    if (!required && matches.length === 0) return [];
    assert.equal(matches.length, 1, "Expected one Sonar scope property: " + property);
    const values = matches[0].slice(key.length).split(",").map(value => value.trim());
    assert.ok(values.every(value => value && !/[\\{}[\]!]/.test(value)), "Unsupported Sonar scope: " + property);
    return values;
  }
  const exclusions = [...patterns("sonar.exclusions", true), ...patterns("sonar.coverage.exclusions", false)];
  return file => !exclusions.some(pattern => posix.matchesGlob(file, pattern));
}

function counter(lines, source, prefix) {
  const values = lines.filter(line => line.startsWith(prefix));
  assert.equal(values.length, 1, "Missing LCOV counter: " + source + " " + prefix);
  const value = values[0].slice(prefix.length);
  assert.match(value, /^\d+$/, "Invalid LCOV counter: " + source);
  const count = Number(value);
  assert.ok(Number.isSafeInteger(count), "Unsafe LCOV counter: " + source);
  return count;
}

function normalizeLCOV(root, raw, scope, admitted) {
  assert.ok(raw.trimEnd().endsWith("end_of_record"), "Incomplete LCOV report");
  const records = [];
  const measured = new Set();
  let external = 0, outsideScope = 0, hit = 0, found = 0;
  for (const record of raw.split(/^end_of_record\r?$/m)) {
    const lines = record.split(/\r?\n/).filter(Boolean);
    if (!lines.length) continue;
    const paths = lines.filter(line => line.startsWith("SF:"));
    assert.equal(paths.length, 1, "Invalid LCOV source record");
    const file = relative(root, resolve(root, paths[0].slice(3).replaceAll("\\", "/"))).replaceAll("\\", "/");
    if (isAbsolute(file) || file === ".." || file.startsWith("../")) {
      external++;
      continue;
    }
    assert.ok(file, "Invalid LCOV source path");
    if (!scope(file)) {
      outsideScope++;
      continue;
    }
    assert.ok(admitted.has(file), "LCOV_SOURCE_NOT_ADMITTED " + file);
    const covered = counter(lines, file, "LH:");
    const total = counter(lines, file, "LF:");
    assert.ok(covered <= total, "Invalid actual coverage: " + file);
    hit += covered;
    found += total;
    assert.ok(Number.isSafeInteger(hit) && Number.isSafeInteger(found), "Unsafe total LCOV counters");
    measured.add(file);
    // Preserve every measured record, including repeated evaluations. Sonar
    // owns aggregation and thresholds; no counter is generated here.
    records.push(lines.map(line => line.startsWith("SF:") ? "SF:" + file : line).join("\n") + "\nend_of_record\n");
  }
  for (const file of requiredSources) assert.ok(measured.has(file), "Real test coverage missing required source: " + file);
  assert.ok(found > 0 && hit > 0 && hit <= found, "Invalid actual coverage");
  return { bytes: Buffer.from(records.join("")), count: measured.size, records: records.length, external, outsideScope, hit, found };
}

function publishCoverage(root) {
  const select = suites => suites.source;
  const { count, result } = withPublication(root, () => {
    const before = candidate(root, select);
    const files = before.files;
    const scope = sonarScope(root);
    const raw = nativeTests(root, files, 4, true);
    checkCandidate(root, before, select);
    const result = normalizeLCOV(root, raw, scope, new Set(before.snapshot.files));
    assert.ok(result.bytes.length <= maxReportBytes, "Normalized LCOV exceeds bounded report size");
    return { bytes: result.bytes, verify: () => checkCandidate(root, before, select), result: { count: files.length, result } };
  });
  console.log("NATIVE_NODE_TEST_EXECUTION_PASS files=" + count);
  console.log("LCOV_EXTERNAL_RECORDS_EXCLUDED count=" + result.external);
  console.log("LCOV_SONAR_SCOPE_RECORDS_EXCLUDED count=" + result.outsideScope);
  console.log("REAL_SOURCE_LCOV_PASS files=" + result.count + " records=" + result.records +
    " record_hits=" + result.hit + " record_lines=" + result.found +
    " unique_line_percentage=NOT_COMPUTED scanner_owns_aggregation=true other_sources_not_assumed_covered=true");
}

// The CLI always uses its own checkout. The explicit root is the native
// integration seam for isolated repositories, not a CLI override.
export function runCoverage(args, checkout = repositoryRoot, cwd = process.cwd()) {
  const root = resolve(checkout);
  assert.ok(args.length === 0 || (args.length === 1 && ["--check-discovery", "--project", "--shared", "--operator-runtime", "--windows-platform"].includes(args[0])),
    "Usage: node tools/dev/run-coverage.mjs [--check-discovery | --project (from project root) | --shared | --operator-runtime | --windows-platform]");
  switch (args[0]) {
    case "--check-discovery": {
      const { suites } = candidate(root, suites => [...suites.source, ...suites.operatorRuntime, ...suites.localDeveloper]);
      assert.ok(suites.source.length, "No admitted source tests");
      console.log("SOURCE_TEST_DISCOVERY_PASS count=" + (suites.source.length + suites.operatorRuntime.length + suites.localDeveloper.length) +
        " source=" + suites.source.length + " operator_runtime=" + suites.operatorRuntime.length + " local_developer=" + suites.localDeveloper.length);
      break;
    }
    case "--project":
      testSuite(root, suites => projectInventory(root, cwd, suites), 2);
      break;
    case "--shared":
      testSuite(root, suites => suites.source.filter(file => /^(tools|tests|infra)\//.test(file)), 4);
      break;
    case "--operator-runtime": {
      const count = testSuite(root, suites => suites.operatorRuntime, 1);
      console.log("OPERATOR_RUNTIME_TESTS_PASS files=" + count);
      break;
    }
    case "--windows-platform": {
      assert.equal(process.platform, "win32", "Windows platform tests require Windows");
      const count = testSuite(root, suites => discoverWindowsPlatformTests(root, suites), 2);
      console.log("WINDOWS_PLATFORM_TESTS_PASS files=" + count + " powershell_coverage=NOT_MEASURED");
      break;
    }
    default:
      publishCoverage(root);
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) runCoverage(process.argv.slice(2));
