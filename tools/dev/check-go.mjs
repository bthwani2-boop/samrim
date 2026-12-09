#!/usr/bin/env node
// Native owner checks: independent quality phases, verified dependencies
// before execution, no inherited test selectors, and complete coverage only.
import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, relative, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";

export const services = Object.freeze(["identity", "dsh", "wlt"]);

export function parseArgs(argv) {
  let mode = "quick";
  let moduleName;
  let sonarReport = false;
  let explicitMode = false;
  for (const arg of argv) {
    if (["--quick", "--ci", "--coverage"].includes(arg)) {
      if (explicitMode) throw new Error("Conflicting Go check modes");
      explicitMode = true;
      mode = arg.slice(2);
    } else if (arg === "--sonar-report" && !sonarReport) {
      sonarReport = true;
    } else if (arg.startsWith("--module=") && moduleName === undefined) {
      moduleName = arg.slice("--module=".length);
    } else {
      throw new Error("Unknown Go check argument: " + arg);
    }
  }
  if (moduleName !== undefined && !services.includes(moduleName)) throw new Error("Unknown Go service: " + moduleName);
  if (sonarReport && (mode === "quick" || moduleName !== undefined)) {
    throw new Error("Sonar report requires --ci or --coverage for all owners");
  }
  return { mode, moduleName, sonarReport };
}

// Race execution belongs to the native hosted Linux producer only.
// Runner variables are routing metadata, not authentication.
export function requireModeEnvironment(mode, env = process.env, platform = process.platform) {
  if (mode === "ci" && (platform !== "linux" || env.GITHUB_ACTIONS !== "true" ||
      env.RUNNER_ENVIRONMENT !== "github-hosted" || env.RUNNER_OS !== "Linux")) {
    throw new Error("GO_RACE_REQUIRES_HOSTED_LINUX_CI");
  }
}

export function parseVersion(output) {
  return /^go version go(\d+\.\d+\.\d+)(?=\s|$)/m.exec(output)?.[1] ?? null;
}

// Resolve one exact installed executable for workspace and source checks.
// An explicit absolute selection is authoritative; native discovery is used
// only when it is absent. Never execute a relative candidate or retry via PATH.
export function resolvePinnedGo(expected, env = process.env, spawn = spawnSync, platform = process.platform) {
  const windows = platform === "win32";
  const path = windows ? win32 : posix;
  const absolute = value => typeof value === "string" && path.isAbsolute(value) &&
    (!windows || path.parse(value).root.length > 1);
  let candidates;
  if (env.GO_EXECUTABLE !== undefined) {
    if (!absolute(env.GO_EXECUTABLE)) throw new Error("Exact Go executable must be an absolute path");
    candidates = [env.GO_EXECUTABLE];
  } else {
    const lookup = spawn(windows ? "where.exe" : "which", windows ? ["go"] : ["-a", "go"], {
      encoding: "utf8", windowsHide: true, env, timeout: 20000,
    });
    candidates = lookup.status === 0
      ? [...new Set((lookup.stdout ?? "").split(/\r?\n/).map(value => value.trim()).filter(absolute))]
      : [];
  }
  const observed = [];
  for (const executable of candidates) {
    const result = spawn(executable, ["version"], {
      encoding: "utf8", windowsHide: true, timeout: 20000,
      env: { ...env, GOTOOLCHAIN: "local", GOPROXY: "off" },
    });
    const version = result.status === 0 ? parseVersion(result.stdout ?? "") : null;
    if (version === expected) return executable;
    observed.push(version ?? "unavailable");
  }
  throw new Error("Go version mismatch: expected " + expected + ", found " + (observed.join(", ") || "unavailable"));
}

// This environment belongs only to native source checks, never to the
// separately authorized PostgreSQL integration runner. Keep tool/cache/proxy
// settings but exclude inherited selectors, target overrides and owner data.
export function sourceEnvironment(inherited = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(inherited)) {
    if (/^(?:BTHWANI_|IDENTITY_|DSH_|WLT_|REF_|PG[A-Z]|DATABASE_URL$|GOFLAGS$|GOENV$|GOOS$|GOARCH$|GOEXPERIMENT$|GOTOOLCHAIN$|GOWORK$|GOROOT$|GOCACHEPROG$|GOAMD64$|GO386$|GOARM$|GOARM64$|GOMIPS(?:64)?$|GOPPC64$|GORISCV64$|GOWASM$)/i.test(key)) continue;
    env[key] = value;
  }
  return { ...env, GOTOOLCHAIN: "local", GOWORK: "off", GOENV: "off", GOFLAGS: "-mod=readonly" };
}

function requireDirectory(directory) {
  const entry = lstatSync(directory);
  if (!entry.isDirectory() || entry.isSymbolicLink() ||
      relative(resolve(directory), realpathSync.native(directory)) !== "") {
    throw new Error("Unsafe Go owner directory: " + directory);
  }
}

export function discoverModules(root, moduleName) {
  if (moduleName !== undefined && !services.includes(moduleName)) throw new Error("Unknown Go service: " + moduleName);
  const selected = moduleName ? [moduleName] : [...services];
  const missing = selected.filter(name => {
    const directory = join(root, "services", name, "backend");
    const entry = lstatSync(join(directory, "go.mod"), { throwIfNoEntry: false });
    if (!entry?.isFile() || entry.isSymbolicLink()) return true;
    requireDirectory(directory);
    return false;
  });
  if (missing.length) throw new Error("Required Go owner module not found: " + missing.join(", "));
  return selected;
}

// Physical owner inventory, including Go files omitted by native wildcard selection.
// A nested module is never a second owner.
export function listGoFiles(directory) {
  const root = resolve(directory);
  const files = [];
  function walk(folder) {
    requireDirectory(folder);
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (entry.name === ".git") continue;
      const file = join(folder, entry.name);
      if (entry.isSymbolicLink()) throw new Error("Linked Go owner source: " + file);
      if (folder !== root && entry.name.toLowerCase() === "go.mod") {
        throw new Error("Nested Go module boundary: " + file);
      }
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile() && entry.name.endsWith(".go")) files.push(file);
    }
  }
  walk(root);
  // Source paths use ordinal UTF-16 order, independent of locale.
  return files.sort((left, right) => {
    if (left < right) return -1;
    if (left > right) return 1;
    return 0;
  });
}

function run(executable, args, cwd, env, { timeout = 300000, inspect } = {}) {
  const command = /(?:^|[\\/])gofmt(?:\.exe)?$/i.test(executable) && args[0] === "-l"
    ? "-l (" + (args.length - 1) + " source files)"
    : args.join(" ");
  process.stdout.write("RUN " + executable + " " + command + " [" + cwd + "]\n");
  const result = spawnSync(executable, args, {
    cwd, env, encoding: "utf8", windowsHide: true, timeout, maxBuffer: 64 * 1024 * 1024,
  });
  const stdout = result.stdout ?? "";
  if (!inspect || result.status !== 0 || result.error) process.stdout.write(stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(executable + " exited " + result.status);
  if (!inspect) return stdout;
  try {
    return inspect(stdout);
  } catch (error) {
    process.stdout.write(stdout);
    throw error;
  }
}

// Failed formatting and full vet do not suppress independent test execution.
// Failed dependency integrity does prohibit executing that module's tests.
export function verifyOwnerPhases(phases, log = console) {
  const failed = [];
  const attempt = (name, operation) => {
    try {
      const result = operation();
      log.log("GO_PHASE_PASS phase=" + name);
      return { ok: true, result };
    } catch (error) {
      failed.push(name);
      log.error("GO_PHASE_FAIL phase=" + name + ": " + error.message);
      return { ok: false };
    }
  };
  attempt("format", phases.format);
  const dependencies = attempt("dependencies", phases.dependencies);
  let measured;
  if (dependencies.ok) {
    attempt("vet", phases.vet);
    measured = attempt("test", () => phases.test(dependencies.result));
  } else {
    log.error("GO_PHASE_NOT_RUN phase=vet,test reason=dependency_integrity");
  }
  if (failed.length) throw new Error("Go owner phases failed: " + failed.join(", "));
  return measured.result;
}

// Admit the pinned Go test JSON lifecycle, not log messages or metadata as outcomes.
// The native converter emits attr metadata with optional Key/Value fields.
// Artifacts and benchmarks are not requested by this runner and are not admitted.
export function admitNativeGoTests(output, expectedPackages) {
  if (!(expectedPackages instanceof Set) || !expectedPackages.size) {
    throw new Error("NATIVE_GO_TEST_PACKAGE_INVENTORY_MISMATCH");
  }
  const packages = new Map();
  let passed = 0;
  let skipped = 0;
  const deferred = [];
  const invalid = () => { throw new Error("NATIVE_GO_TEST_EVENT_INVALID"); };
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const event = JSON.parse(line);
    if (!event || typeof event.Action !== "string") invalid();
    const { Action: action, Package: name, Test: testName } = event;
    if (action === "fail" || action === "build-fail") throw new Error("NATIVE_GO_TEST_FAILED");
    if (action === "build-output") {
      if (typeof event.ImportPath !== "string" || !event.ImportPath || typeof event.Output !== "string") invalid();
      continue;
    }
    if (typeof name !== "string" || !name ||
        (testName !== undefined && (typeof testName !== "string" || !testName))) invalid();
    if (action === "start") {
      if (testName !== undefined || packages.has(name)) invalid();
      if (!expectedPackages.has(name)) throw new Error("NATIVE_GO_TEST_PACKAGE_INVENTORY_MISMATCH: unexpected=" + name);
      packages.set(name, { tests: new Map(), complete: false });
      continue;
    }
    const pkg = packages.get(name);
    if (!pkg || pkg.complete) invalid();
    const state = pkg.tests.get(testName);
    if (action === "output") {
      if (typeof event.Output !== "string" || (testName !== undefined && state === undefined)) invalid();
      continue;
    }
    if (testName === undefined) {
      if (action !== "pass" && action !== "skip") invalid();
      if ([...pkg.tests.values()].some(value => value !== "complete")) {
        throw new Error("NATIVE_GO_TEST_EXECUTION_INCOMPLETE");
      }
      if (action === "skip" && pkg.tests.size) invalid();
      pkg.complete = true;
      continue;
    }
    switch (action) {
      case "run":
        if (state !== undefined) invalid();
        pkg.tests.set(testName, "running");
        break;
      case "pause":
      case "cont":
        if (state !== (action === "pause" ? "running" : "paused")) invalid();
        pkg.tests.set(testName, action === "pause" ? "paused" : "running");
        break;
      case "attr": {
        const { Key: key = "", Value: value = "" } = event;
        if ((state !== "running" && state !== "paused") ||
            typeof key !== "string" || /\p{White_Space}/u.test(key) ||
            typeof value !== "string" || /[\r\n]/u.test(value)) invalid();
        break;
      }
      case "pass":
      case "skip":
        if (state !== "running") throw new Error("NATIVE_GO_TEST_OUTCOME_WITHOUT_RUN");
        pkg.tests.set(testName, "complete");
        if (action === "pass") passed++;
        else {
          if (/\s/u.test(name) || /\s/u.test(testName)) invalid();
          skipped++;
          deferred.push(name + "\t" + testName);
        }
        break;
      default:
        invalid();
    }
  }
  const missing = [...expectedPackages].filter(name => !packages.has(name));
  if (missing.length) throw new Error("NATIVE_GO_TEST_PACKAGE_INVENTORY_MISMATCH: missing=" + missing.join(", "));
  if ([...packages.values()].some(pkg => !pkg.complete)) throw new Error("NATIVE_GO_TEST_EXECUTION_INCOMPLETE");
  if (!passed) throw new Error("NATIVE_GO_TEST_EXECUTION_EMPTY");
  return { passed, skipped, deferred: deferred.sort() };
}
export function admitNativeGoCoverage(output) {
  const totals = [...output.matchAll(/^total:\s+\(statements\)\s+(\d+(?:\.\d+)?)%\s*$/gm)];
  const percent = Number(totals[0]?.[1]);
  if (totals.length !== 1 || !(percent > 0 && percent <= 100)) throw new Error("NATIVE_GO_COVERAGE_NOT_MEASURED");
  return percent;
}

function nativeOwnerTests(directory, mode, sonarReport, executable, env, expectedPackages) {
  // Full go vet has its own phase; do not execute the default subset again.
  const args = ["test", "-json", "-vet=off", "-count=1"];
  const execute = extra => {
    const outcome = run(executable, [...args, ...extra, "./..."], directory, env, {
      timeout: 600000,
      inspect: output => admitNativeGoTests(output, expectedPackages),
    });
    console.log("NATIVE_GO_TEST_EXECUTION_PASS tests=" + outcome.passed + " skipped=" + outcome.skipped);
    return outcome;
  };
  if (mode === "quick") {
    execute([]);
    return undefined;
  }
  if (mode === "ci") args.push("-race");
  if (sonarReport) args.push("-covermode=atomic", "-coverpkg=./...");
  const scratch = mkdtempSync(join(tmpdir(), "bthwani-go-"));
  try {
    const profile = join(scratch, "coverage.out");
    const outcome = execute(["-coverprofile=" + profile]);
    // Native Go validates its own report; reject a valid but unmeasured profile.
    const percent = run(executable, ["tool", "cover", "-func=" + profile], directory, env, { inspect: admitNativeGoCoverage });
    console.log("NATIVE_GO_COVERAGE_PASS percent=" + percent);
    return sonarReport ? { profile: readFileSync(profile), deferred: outcome.deferred } : undefined;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

// Native Go decides which files actually enter build and test. Reconcile that
// inventory with the physical owner source, not a duplicate exclusion list.
function verifyNativeSourceSelection(directory, files, mode, executable, env) {
  const template = "package:{{.ImportPath}}{{println}}" + ["GoFiles", "CgoFiles", "TestGoFiles", "XTestGoFiles"]
    .map(field => "{{range ." + field + "}}file:{{$.Dir}}/{{.}}{{println}}{{end}}").join("");
  const flags = mode === "ci" ? ["-race"] : [];
  const output = run(executable, ["list", ...flags, "-f", template, "./..."], directory, env);
  const packages = new Set();
  const selected = new Set();
  for (const line of output.split(/\r?\n/).filter(Boolean)) {
    if (line.startsWith("package:") && line.length > 8 && !packages.has(line.slice(8))) {
      packages.add(line.slice(8));
    } else if (line.startsWith("file:") && line.length > 5) {
      selected.add(relative(directory, resolve(line.slice(5))));
    } else {
      throw new Error("Invalid native Go source inventory: " + line);
    }
  }
  const missing = files.map(file => relative(directory, file)).filter(file => !selected.delete(file));
  if (!packages.size || missing.length || selected.size) {
    throw new Error("Incomplete native Go source selection: omitted=" + missing.join(", ") + "; unexpected=" + [...selected].join(", "));
  }
  return packages;
}

function checkOwner(root, name, mode, sonarReport, executable, formatter, env) {
  discoverModules(root, name);
  const directory = join(root, "services", name, "backend");
  const files = listGoFiles(directory);
  if (!files.length) throw new Error("No Go source files in " + name);
  return verifyOwnerPhases({
    format() {
      const unformatted = run(formatter, ["-l", ...files], directory, env, { timeout: 30000 }).trim();
      if (unformatted) throw new Error("gofmt failed for " + name + ": " + unformatted);
    },
    dependencies() {
      run(executable, ["mod", "verify"], directory, env);
      return verifyNativeSourceSelection(directory, files, mode, executable, env);
    },
    vet: () => run(executable, ["vet", "./..."], directory, env),
    test: expectedPackages => nativeOwnerTests(directory, mode, sonarReport, executable, env, expectedPackages),
  });
}

// Keep every owner outcome observable, without permitting partial publication.
export function checkOwners(selected, check, log = console) {
  const results = new Map();
  const failures = [];
  for (const name of selected) {
    try {
      results.set(name, check(name));
      log.log("GO_CHECK_PASS service=" + name + " database_integration=NOT_RUN");
    } catch (error) {
      failures.push(name);
      log.error("GO_CHECK_FAIL service=" + name + ": " + error.message);
    }
  }
  if (failures.length) throw new Error("Go owner verification failed: " + failures.join(", "));
  return results;
}

function requireFreshReports(directory, revision) {
  if (revision && lstatSync(join(directory, "go-deferred-tests.tsv"), { throwIfNoEntry: false })) {
    throw new Error("Refusing existing deferred Go test evidence");
  }
  if (lstatSync(directory, { throwIfNoEntry: false })) requireDirectory(directory);
  for (const name of services) {
    if (lstatSync(join(directory, name + "-go.out"), { throwIfNoEntry: false })) {
      throw new Error("Refusing existing Sonar Go coverage output: " + name);
    }
  }
}

function publishReports(directory, results, revision) {
  if (results.size !== services.length || services.some(name => {
    const evidence = results.get(name);
    return !Buffer.isBuffer(evidence?.profile) || evidence.profile.length === 0 || !Array.isArray(evidence.deferred);
  })) throw new Error("Incomplete Sonar Go coverage inventory");
  requireFreshReports(directory, revision);
  mkdirSync(directory, { recursive: true });
  requireDirectory(directory);
  const deferred = [...results.values()].flatMap(evidence => evidence.deferred).sort();
  if (new Set(deferred).size !== deferred.length) throw new Error("Duplicate deferred Go test identity");
  for (const [name, evidence] of results) writeFileSync(join(directory, name + "-go.out"), evidence.profile, { flag: "wx" });
  if (revision) {
    writeFileSync(join(directory, "go-deferred-tests.tsv"),
      ["revision\t" + revision, ...deferred, ""].join("\n"), { flag: "wx" });
  }
  console.log("SONAR_GO_REPORTS_PASS owners=" + results.size);
}

// Preserve only the installed toolchain's effective cache directories from
// its existing configuration, not flags, selectors or owner credentials.
function configuredCaches(executable, root, inherited, spawn) {
  const env = sourceEnvironment(inherited);
  delete env.GOENV;
  // Consult native configuration only to resolve the two cache paths.
  const configured = Object.entries(inherited).find(([key]) => key.toUpperCase() === "GOENV");
  if (configured) env.GOENV = configured[1];
  const result = spawn(executable, ["env", "-json", "GOCACHE", "GOMODCACHE"], {
    cwd: root, env: { ...env, GOFLAGS: "-mod=readonly" },
    encoding: "utf8", windowsHide: true, timeout: 20000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error("Unable to resolve native Go cache configuration");
  const caches = JSON.parse(result.stdout);
  if (typeof caches.GOCACHE !== "string" || !caches.GOCACHE ||
      typeof caches.GOMODCACHE !== "string" || !caches.GOMODCACHE) {
    throw new Error("Incomplete native Go cache configuration");
  }
  return { GOCACHE: caches.GOCACHE, GOMODCACHE: caches.GOMODCACHE };
}

export function prepareSourceGo(expected, root, inherited = process.env, spawn = spawnSync, platform = process.platform) {
  const env = sourceEnvironment(inherited);
  const executable = resolvePinnedGo(expected, env, spawn, platform);
  return { executable, env: { ...env, ...configuredCaches(executable, root, inherited, spawn) } };
}

export function main(argv = process.argv.slice(2), root = resolve(fileURLToPath(new URL("../..", import.meta.url)))) {
  const { mode, moduleName, sonarReport } = parseArgs(argv);
  requireModeEnvironment(mode);
  const expected = readFileSync(join(root, ".go-version"), "utf8").trim();
  const { executable, env } = prepareSourceGo(expected, root);
  if (parseVersion(run(executable, ["version"], root, env, { timeout: 20000 })) !== expected) {
    throw new Error("Go toolchain changed");
  }
  const goRoot = run(executable, ["env", "GOROOT"], root, env, { timeout: 20000 }).trim();
  const formatter = join(goRoot, "bin", process.platform === "win32" ? "gofmt.exe" : "gofmt");
  const selected = moduleName ? [moduleName] : [...services];
  const coverage = join(root, "coverage");
  const revision = sonarReport && mode === "ci" ? run("git", ["rev-parse", "--verify", "HEAD"], root, env).trim() : undefined;
  if (revision !== undefined && (!/^[a-f0-9]{40}$/.test(revision) || revision !== env.CI_SOURCE_SHA)) {
    throw new Error("Deferred Go evidence candidate mismatch");
  }
  if (sonarReport) requireFreshReports(coverage, revision);
  const results = checkOwners(selected, name => {
    console.log("GO_SERVICE=" + name + " MODE=" + mode);
    return checkOwner(root, name, mode, sonarReport, executable, formatter, env);
  });
  if (revision && run("git", ["rev-parse", "--verify", "HEAD"], root, env).trim() !== revision) {
    throw new Error("Go evidence candidate changed during execution");
  }
  if (sonarReport) publishReports(coverage, results, revision);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error("GO_CHECK_FAIL " + error.message);
    process.exitCode = 1;
  }
}
