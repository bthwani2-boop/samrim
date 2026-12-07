import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { discoverNodeSourceTests, discoverWindowsPlatformTests, discoverWorkspaceTestSuites } from "./source-test-discovery.mjs";

function fixture(callback) {
  const root = mkdtempSync(join(tmpdir(), "bthwani-test-inclusion-"));
  const folder = join(root, "apps", "customer", "src", "features");
  const add = (file, text = "") => {
    const path = join(folder, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    return path;
  };
  try {
    return callback({ root, folder, add });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("new nested .test.mjs is discovered without Git tracking", () => fixture(({ root, folder, add }) => {
  add("cart/new-cart.test.mjs", 'import test from "node:test"; test("pass", () => {});');
  add("store/nested/other.test.mjs");
  add("store/product.tsx");
  assert.deepEqual(discoverNodeSourceTests(root, folder), [
    "apps/customer/src/features/cart/new-cart.test.mjs",
    "apps/customer/src/features/store/nested/other.test.mjs",
  ]);
}));

test("project and workspace discovery share deterministic ordinal ordering", () => fixture(({ root, folder, add }) => {
  const names = ["z.test.mjs", "a.test.mjs", "Z-test.test.mjs", "_test.test.mjs", "é.test.mjs"];
  for (const name of names) add(name);
  const expected = ["Z-test.test.mjs", "_test.test.mjs", "a.test.mjs", "z.test.mjs", "é.test.mjs"]
    .map(name => "apps/customer/src/features/" + name);
  assert.deepEqual(discoverNodeSourceTests(root, folder), expected);
  assert.deepEqual(Object.values(discoverWorkspaceTestSuites(root)).flat().sort(), expected);
  assert.deepEqual(discoverWorkspaceTestSuites(root).source, expected);
}));

test("test.tsx, test.ts and spec.tsx cannot silently escape CI coverage", () => {
  for (const name of ["cart/cart.test.tsx", "cart/cart.test.ts", "cart/cart.spec.tsx", "cart/cart.test.js"]) {
    fixture(({ root, folder, add }) => {
      add(name);
      assert.throws(() => discoverNodeSourceTests(root, folder),
        (e) => e.message.includes("UNSUPPORTED_SOURCE_TEST_FORMAT") && e.message.includes(name));
    });
  }
});

test("native default test names cannot silently escape the canonical test format", () => {
  for (const name of ["test.mjs", "orders-test.mjs", "orders_test.mjs", "test-orders.mjs", "test/orders.mjs", "orders-test.mts"]) {
    fixture(({ root, folder, add }) => {
      add(name, 'import test from "node:test"; test("native discovery sentinel", () => { throw new Error("NATIVE_DISCOVERY_SENTINEL"); });');
      const env = { ...process.env };
      delete env.NODE_TEST_CONTEXT;
      const native = spawnSync(process.execPath, ["--test", "--test-reporter=tap"], {
        cwd: root, env, encoding: "utf8", timeout: 15000,
      });
      assert.equal(native.status, 1, native.stdout + native.stderr);
      assert.match(native.stdout, /NATIVE_DISCOVERY_SENTINEL/);
      assert.throws(() => discoverNodeSourceTests(root, folder),
        error => error.message.includes("UNSUPPORTED_SOURCE_TEST_FORMAT") && error.message.includes(name));
    });
  }
});

test("native default tests outside owner roots cannot escape source admission", () => coverageFixture(({ add, run }) => {
  add("test.mjs", 'import test from "node:test"; test("must not be omitted", () => {});');
  const result = run("--check-discovery");
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /SOURCE_TEST_NOT_DISCOVERED test\.mjs/);
  assert.doesNotMatch(result.stdout, /SOURCE_TEST_DISCOVERY_PASS/);
}));

test("a newly discovered failing Node test fails the underlying test process", () => fixture(({ root, folder, add }) => {
  const file = add("orders/failure.test.mjs",
    'import test from "node:test"; import assert from "node:assert/strict"; test("bad", () => assert.equal(1, 2));');
  assert.equal(discoverNodeSourceTests(root, folder).length, 1);
  const env = { ...process.env };
  // A nested Node runner must not inherit the enclosing node:test child marker.
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ["--test", "--test-reporter=tap", file], {
    encoding: "utf8", timeout: 15000, env,
  });
  assert.equal(result.status, 1);
  assert.match(result.stdout + result.stderr, /not ok|ERR_ASSERTION/);
}));

test("new untracked infrastructure, tooling and package tests enter the actual workspace input set", () => {
  const root = mkdtempSync(join(tmpdir(), "bthwani-workspace-inclusion-"));
  try {
    const add = (relativePath) => {
      const full = join(root, relativePath);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, "");
    };
    add("infra/new-safety.test.mjs");
    add("tools/dev/future-guard.test.mjs");
    add("packages/new-package/src/new-lib.test.mjs");
    add("apps/merchant/src/features/orders/missing-owner.test.mjs");
    add("apps/customer/node_modules/hidden.test.mjs");
    add("apps/captain/.expo/generated.test.mjs");
    assert.deepEqual(Object.values(discoverWorkspaceTestSuites(root)).flat().sort(), [
      "apps/merchant/src/features/orders/missing-owner.test.mjs",
      "infra/new-safety.test.mjs",
      "packages/new-package/src/new-lib.test.mjs",
      "tools/dev/future-guard.test.mjs",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("linked source directories cannot hide untracked test suites from CI", (t) => fixture(({ root, folder }) => {
  const outside = join(root, "hidden-tests");
  mkdirSync(folder, { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "hidden.test.mjs"), "import test from 'node:test'; test('hidden', () => {});");
  try {
    symlinkSync(outside, join(folder, "orders"), "junction");
  } catch (error) {
    if (["EPERM", "EACCES", "ENOTSUP"].includes(error.code)) return t.skip("source links unavailable");
    throw error;
  }
  assert.throws(() => discoverNodeSourceTests(root, folder),
    /UNSCANNED_SOURCE_LINK apps\/customer\/src\/features\/orders/);
}));

test("linked workspace source roots cannot import tests outside their owner", (t) => fixture(({ root }) => {
  const outside = join(root, "external-tests");
  mkdirSync(outside);
  writeFileSync(join(outside, "outside.test.mjs"), "export {};");
  try {
    symlinkSync(outside, join(root, "tools"), "junction");
  } catch (error) {
    if (["EPERM", "EACCES", "ENOTSUP"].includes(error.code)) return t.skip("source links unavailable");
    throw error;
  }
  assert.throws(() => Object.values(discoverWorkspaceTestSuites(root)).flat().sort(), /UNSCANNED_SOURCE_LINK tools/);
}));

test("generated dependency symlinks remain excluded, without hiding authored source", (t) => fixture(({ root, folder }) => {
  const generated = join(root, "installed-dependency");
  mkdirSync(generated, { recursive: true });
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(generated, "generated.test.mjs"), "export {};");
  try {
    symlinkSync(generated, join(folder, "node_modules"), "junction");
  } catch (error) {
    if (["EPERM", "EACCES", "ENOTSUP"].includes(error.code)) return t.skip("source links unavailable");
    throw error;
  }
  assert.deepEqual(discoverNodeSourceTests(root, folder), [],
    "generated dependency links are deliberately out of the source test set");
}));

test("unsupported new tooling tests fail closed rather than disappear from CI", () => {
  const root = mkdtempSync(join(tmpdir(), "bthwani-tools-inclusion-"));
  try {
    const file = join(root, "tools", "dev", "new-tool.test.tsx");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "");
    assert.throws(() => Object.values(discoverWorkspaceTestSuites(root)).flat().sort(), /UNSUPPORTED_SOURCE_TEST_FORMAT tools\/dev\/new-tool\.test\.tsx/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function coverageFixture(callback) {
  const root = mkdtempSync(join(tmpdir(), "bthwani-lcov-publication-"));
  const add = (relativePath, contents) => {
    const file = join(root, relativePath);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, contents);
    return file;
  };
  try {
    for (const name of ["run-coverage.mjs", "source-test-discovery.mjs", "source-snapshot.mjs"]) {
      const target = add(`tools/dev/${name}`, "");
      copyFileSync(fileURLToPath(new URL(`./${name}`, import.meta.url)), target);
    }
    add("tools/security/verify-secrets.mjs",readFileSync(new URL("../security/verify-secrets.mjs",import.meta.url),"utf8"));
    add(".gitignore", "coverage/\ntools/dev/ignored.test.mjs\n");
    add("tools/dev/ts-resolver.mjs", "export {};\n");
    add("sonar-project.properties", readFileSync(new URL("../../sonar-project.properties", import.meta.url), "utf8"));
    add("tools/mobile/verify-app-identity.mjs", "export const measured = 1;\n");
    add("tools/mobile/define-bthwani-expo-app.cjs", "module.exports = 1;\n");
    add("packages/design-system/src/semantics/themes.ts", "export const measured: number = 1;\n");
    add("tools/dev/measure.test.mjs", [
      'import "../mobile/verify-app-identity.mjs";',
      'import "../mobile/define-bthwani-expo-app.cjs";',
      'import "../../packages/design-system/src/semantics/themes.ts";',
      'import test from "node:test"; test("measured sources", () => {});',
    ].join("\n"));
    const report = add("coverage/lcov.info", "STALE_REPORT");
    const git = (...args) => { const result=spawnSync("git",args,{cwd:root,encoding:"utf8",timeout:10000}); assert.equal(result.status,0,result.stderr); };
    git("init","-q","-b","fixture"); git("config","user.name","Source Fixture"); git("config","user.email","source-fixture@example.invalid"); git("config","commit.gpgsign","false"); git("add","--",".gitignore","tools","packages","sonar-project.properties"); git("commit","-qm","fixture baseline");
    const runFrom = (cwd, args = [], preload) => {
      const env = { ...process.env };
      delete env.NODE_TEST_CONTEXT;
      // Invoke the original source on the isolated repository. Native V8
      // coverage follows the actual executing module, not a remapped copy.
      const source = new URL("./run-coverage.mjs", import.meta.url).href;
      const invocation = 'import { runCoverage } from ' + JSON.stringify(source) +
        '; runCoverage(process.argv.slice(1), ' + JSON.stringify(root) + ');';
      return spawnSync(process.execPath, [
        ...(preload ? ["--import", pathToFileURL(preload).href] : []),
        "--input-type=module", "--eval", invocation, "--", ...args,
      ], { cwd, env, encoding: "utf8", timeout: 30000 });
    };
    const run = (...args) => runFrom(root, args);
    return callback({ root, add, report, run, runFrom });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("canonical inventory rejects admitted tests outside all execution owners", () => coverageFixture(({ add, report, run, runFrom, root }) => {
  const misplaced = "misplaced.test.mjs";
  add(misplaced, 'import test from "node:test"; test("must not be silently omitted", () => {});');
  add("apps/customer/customer.test.mjs", 'import test from "node:test"; test("customer", () => {});');
  add("tests/operator-runtime/runtime.test.mjs", 'import test from "node:test"; test("runtime", () => {});');
  for (const result of [
    run("--check-discovery"),
    runFrom(join(root, "apps/customer"), ["--project"]),
    run("--operator-runtime"),
    run("--shared"),
    run(),
  ]) {
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /SOURCE_TEST_NOT_DISCOVERED misplaced\.test\.mjs/);
    assert.doesNotMatch(result.stdout, /NATIVE_NODE_TEST_EXECUTION_PASS|SOURCE_TEST_DISCOVERY_PASS/);
  }
  assert.equal(existsSync(report), false);
}));
test("one exhaustive inventory separates source, runtime and local developer tests", () => coverageFixture(({ root, add, report, run }) => {
  const runtime = "tests/operator-runtime/real-http.test.mjs";
  const source = "apps/control-panel/tests/source.test.mjs";
  const local = "tools/dev/graphify-local.test.mjs";
  add(local, 'throw new Error("LOCAL_DEVELOPER_TEST_MUST_NOT_RUN_IN_CI");');
  add(runtime, 'import test from "node:test"; test("runtime must actually execute", () => { throw new Error("runtime failure"); });');
  add(source, 'import test from "node:test"; test("source only", () => {});');
  const suites = discoverWorkspaceTestSuites(root);
  assert.deepEqual(suites.operatorRuntime, [runtime]);
  assert.ok(suites.source.includes(source));
  assert.ok(!suites.source.includes(runtime));
  assert.deepEqual(suites.localDeveloper, [local]);
  assert.ok(!suites.source.includes(local));
  assert.deepEqual([...suites.source, ...suites.operatorRuntime, ...suites.localDeveloper].sort(), Object.values(discoverWorkspaceTestSuites(root)).flat().sort());
  assert.deepEqual(discoverNodeSourceTests(root, join(root, "apps/control-panel")), [source]);
  const check = run("--check-discovery");
  assert.equal(check.status, 0, check.stdout + check.stderr);
  assert.match(check.stdout, /operator_runtime=1 local_developer=1/);
  assert.doesNotMatch(check.stdout + check.stderr, /LOCAL_DEVELOPER_TEST_MUST_NOT_RUN_IN_CI/);
  const coverage = run();
  assert.equal(coverage.status, 0, coverage.stdout + coverage.stderr);
  assert.doesNotMatch(coverage.stdout + coverage.stderr, /runtime must actually execute|LOCAL_DEVELOPER_TEST_MUST_NOT_RUN_IN_CI/);
  const measured = readFileSync(report, "utf8");
  const failedRuntime = run("--operator-runtime");
  assert.equal(failedRuntime.status, 1, failedRuntime.stdout + failedRuntime.stderr);
  assert.match(failedRuntime.stdout + failedRuntime.stderr, /runtime failure/);
  assert.equal(readFileSync(report, "utf8"), measured);
  add(runtime, 'import test from "node:test"; test("runtime acceptance", () => {});');
  const passedRuntime = run("--operator-runtime");
  assert.equal(passedRuntime.status, 0, passedRuntime.stdout + passedRuntime.stderr);
  assert.match(passedRuntime.stdout, /OPERATOR_RUNTIME_TESTS_PASS files=1/);
  assert.doesNotMatch(passedRuntime.stdout, /source only/);
  assert.equal(readFileSync(report, "utf8"), measured);
}));

test("actual checkout admits every current Windows owner", () => {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const suites = discoverWindowsPlatformTests(root);
  assert.ok(suites.includes("apps/customer/src/features/cart/cart-transport.test.mjs"));
  assert.ok(suites.includes("tools/mobile/verify-expo-web-http.test.mjs"));
  assert.equal(new Set(suites).size, suites.length);
});

test("Windows platform admission fails closed when any required suite is missing", () => fixture(({ root }) => {
  assert.throws(() => discoverWindowsPlatformTests(root), /WINDOWS_PLATFORM_TEST_MISSING/);
}));

test("failed test discovery cannot leave previous coverage available", () => coverageFixture(({ add, report, run }) => {
  add("tools/dev/unsupported.test.ts", "export {};");
  const result = run();
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /UNSUPPORTED_SOURCE_TEST_FORMAT/);
  assert.equal(existsSync(report), false, "stale coverage must not survive failed discovery");
}));

test("failed real Node tests cannot publish partial or stale coverage", () => coverageFixture(({ root, add, report, run }) => {
  add("tools/dev/failing.test.mjs", 'import test from "node:test"; test("intentional failure", () => { throw new Error("fixture failure"); });');
  const result = run();
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout + result.stderr, /fixture failure/);
  assert.equal(existsSync(report), false, "failed tests must not publish LCOV");
  assert.deepEqual(readdirSync(join(root, "coverage")), [], "temporary output must be cleaned");
}));

test("incomplete coverage is not published even when the tests pass", () => coverageFixture(({ root, add, report, run }) => {
  rmSync(join(root, "tools/dev/measure.test.mjs"));
  add("tools/dev/passing.test.mjs", 'import test from "node:test"; test("passes without owner measurement", () => {});');
  const result = run();
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /Real test coverage missing required source/);
  assert.doesNotMatch(result.stdout + result.stderr, /^(?:NATIVE_NODE_TEST_EXECUTION_PASS|REAL_SOURCE_LCOV_PASS)(?:\s|$)/m);
  assert.equal(existsSync(report), false);
  assert.deepEqual(readdirSync(join(root, "coverage")), []);
}));

test("native discovery CLI admits isolated source, rejects invalid inputs and never publishes LCOV", () => coverageFixture(({ root, add, report, run }) => {
  // Invoke the real CLI entrypoint against the disposable Git repository.
  // The live checkout is admitted by the outer runner or check:test-inclusion,
  // not a second full-workspace scan inside this test.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const discover = () => spawnSync(process.execPath, ["tools/dev/run-coverage.mjs", "--check-discovery"], {
    cwd: root, env, encoding: "utf8", timeout: 20000,
  });
  const discovery = discover();
  assert.equal(discovery.status, 0, discovery.stdout + discovery.stderr);
  assert.match(discovery.stdout, /^SOURCE_TEST_DISCOVERY_PASS count=1 source=1 operator_runtime=0 local_developer=0$/m);
  assert.equal(readFileSync(report, "utf8"), "STALE_REPORT");

  const ignored = add("tools/dev/ignored.test.mjs", 'throw new Error("IGNORED_EXECUTED");');
  const rejected = discover();
  assert.equal(rejected.status, 1, rejected.stdout + rejected.stderr);
  assert.match(rejected.stderr, /TEST_SOURCE_NOT_ADMITTED tools\/dev\/ignored\.test\.mjs/);
  assert.doesNotMatch(rejected.stdout + rejected.stderr, /SOURCE_TEST_DISCOVERY_PASS|IGNORED_EXECUTED/);
  assert.equal(readFileSync(report, "utf8"), "STALE_REPORT");
  rmSync(ignored);

  const result = run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /^NATIVE_NODE_TEST_EXECUTION_PASS files=1$/m);
  assert.match(result.stdout, /REAL_SOURCE_LCOV_PASS/);
  const lcov = readFileSync(report, "utf8");
  assert.match(lcov, /SF:tools\/mobile\/verify-app-identity\.mjs/);
  assert.doesNotMatch(lcov, /STALE_REPORT/);
  assert.deepEqual(readdirSync(join(root, "coverage")), ["lcov.info"]);
}));

test("external measured modules never enter the owner LCOV report", () => coverageFixture(({ add, report, run }) => {
  const external = mkdtempSync(join(tmpdir(), "bthwani-external-coverage-"));
  try {
    const externalFile = join(external, "external-measured.mjs");
    writeFileSync(externalFile, "export const measured = 42;\n");
    add("tools/dev/external.test.mjs", [
      `import { measured } from ${JSON.stringify(pathToFileURL(externalFile).href)};`,
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'test("actually execute external source", () => assert.equal(measured, 42));',
    ].join("\n"));
    const result = run();
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const lcov = readFileSync(report, "utf8");
    assert.match(lcov, /SF:tools\/mobile\/verify-app-identity\.mjs/);
    assert.doesNotMatch(lcov, /SF:[^\r\n]*external-measured\.mjs/);
  } finally {
    rmSync(external, { recursive: true, force: true });
  }
}));

test("Sonar scope is the single report boundary; generated and test files are not published", () => coverageFixture(({ add, report, run }) => {
  add("services/dsh/clients/generated/operations.mjs", "export const generated = 42;");
  add("services/dsh/clients/owner.mjs", "export const owner = 42;");
  add("apps/customer/src/features/cart/cart-recovery-fixture.mjs", "export function testStorage() { return 42; }");
  add("tools/dev/scope.test.mjs", [
    'import { generated } from "../../services/dsh/clients/generated/operations.mjs";',
    'import { owner } from "../../services/dsh/clients/owner.mjs";',
    'import { testStorage } from "../../apps/customer/src/features/cart/cart-recovery-fixture.mjs";',
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'test("actual owner, generated and fixture code execute", () => { assert.equal(owner, generated); assert.equal(owner, testStorage()); });',
  ].join("\n"));
  const result = run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /^NATIVE_NODE_TEST_EXECUTION_PASS files=2$/m);
  const lcov = readFileSync(report, "utf8");
  assert.match(lcov, /SF:services\/dsh\/clients\/owner\.mjs/);
  assert.doesNotMatch(lcov, /SF:[^\r\n]*\/generated\//);
  assert.doesNotMatch(lcov, /SF:[^\r\n]*\.test\.mjs/);
  assert.doesNotMatch(lcov, /SF:[^\r\n]*cart-recovery-fixture\.mjs/);
}));

test("the effective whole-project scanner scope admits measured owner source outside obsolete roots", () => coverageFixture(({ add, report, run }) => {
  add("sonar-project.properties", "sonar.exclusions=**/*.test.*,**/generated/**\n");
  add("infra/runtime-owner.mjs", "export const ready = true;");
  add("infra/generated/derived.mjs", "export const derived = true;");
  add("infra/runtime-owner.test.mjs", [
    'import { ready } from "./runtime-owner.mjs";',
    'import { derived } from "./generated/derived.mjs";',
    'import assert from "node:assert/strict";',
    'import test from "node:test";',
    'test("actual infrastructure owner", () => assert.equal(ready, derived));',
  ].join("\n"));
  const result = run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const lcov = readFileSync(report, "utf8");
  assert.match(lcov, /SF:infra\/runtime-owner\.mjs/);
  assert.doesNotMatch(lcov, /SF:[^\r\n]*\/generated\/|SF:[^\r\n]*\.test\.mjs/);
}));

test("missing or ambiguous scanner scope cannot publish stale or partial evidence", () => coverageFixture(({ add, report, run }) => {
  for (const properties of [
    "sonar.projectKey=fixture\n",
    "sonar.exclusions=**/*.test.*\nsonar.exclusions=**/generated/**\n",
    "sonar.exclusions=**/*.test.*\nsonar.coverage.exclusions=first.mjs\nsonar.coverage.exclusions=second.mjs\n",
  ]) {
    add("sonar-project.properties", properties);
    const result = run();
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /Expected one Sonar scope property/);
    assert.equal(existsSync(report), false);
  }
}));

test("project feedback executes only the admitted project tests and never replaces full coverage", () => coverageFixture(({ root, add, report, runFrom }) => {
  add("apps/customer/src/selected.test.mjs", 'import test from "node:test"; test("selected customer test", () => {});');
  add("apps/merchant/src/rejected.test.mjs", 'import test from "node:test"; test("unrelated merchant test", () => { throw new Error("unrelated"); });');
  const run = cwd => runFrom(cwd, ["--project"]);
  const selected = run(join(root, "apps/customer"));
  assert.equal(selected.status, 0, selected.stdout + selected.stderr);
  assert.match(selected.stdout, /selected customer test/);
  assert.match(selected.stdout, /^NATIVE_NODE_TEST_EXECUTION_PASS files=1$/m);
  assert.doesNotMatch(selected.stdout, /unrelated merchant test/);
  assert.equal(readFileSync(report, "utf8"), "STALE_REPORT");
  const rejected = run(join(root, "apps/merchant"));
  assert.equal(rejected.status, 1);
  assert.match(rejected.stdout, /unrelated merchant test/);
  assert.doesNotMatch(rejected.stdout + rejected.stderr, /^NATIVE_NODE_TEST_EXECUTION_PASS(?:\s|$)/m);
  assert.equal(run(root).status, 1);
}));

test("shared feedback uses canonical inventory without project, runtime or local-only tests", () => coverageFixture(({ add, report, run }) => {
  const fixture = name => 'import test from "node:test"; test("' + name + '", () => {});';
  add("tools/mobile/selected.test.mjs", fixture("shared mobile"));
  add("tests/selected.test.mjs", fixture("shared test"));
  add("infra/selected.test.mjs", fixture("shared infra"));
  for (const path of ["apps/customer/forbidden.test.mjs", "packages/design-system/forbidden.test.mjs",
    "services/dsh/forbidden.test.mjs", "tests/operator-runtime/forbidden.test.mjs", "tools/dev/graphify-local.test.mjs"]) {
    add(path, 'throw new Error("OUT_OF_SHARED_SCOPE");');
  }
  const accepted = run("--shared");
  assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr);
  for (const name of ["shared mobile", "shared test", "shared infra"]) assert.match(accepted.stdout, new RegExp(name));
  assert.match(accepted.stdout, /^NATIVE_NODE_TEST_EXECUTION_PASS files=4$/m);
  assert.doesNotMatch(accepted.stdout + accepted.stderr, /OUT_OF_SHARED_SCOPE/);
  assert.equal(readFileSync(report, "utf8"), "STALE_REPORT");
  add("tools/mobile/failure.test.mjs", 'import test from "node:test"; test("shared fails", () => { throw new Error("shared failure"); });');
  const rejected = run("--shared");
  assert.equal(rejected.status, 1);
  assert.match(rejected.stdout + rejected.stderr, /shared fails/);
  assert.doesNotMatch(rejected.stdout + rejected.stderr, /^NATIVE_NODE_TEST_EXECUTION_PASS(?:\s|$)/m);
  assert.equal(readFileSync(report, "utf8"), "STALE_REPORT");
}));

test("native LCOV preserves distinct evaluations of the same authored source", () => coverageFixture(({ add, report, run }) => {
  add("tools/dev/repeated-source.mjs", [
    "export function choose(value) {",
    "  if (value) return 1;",
    "  return 2;",
    "}",
  ].join("\n"));
  add("tools/dev/repeated-source.test.mjs", [
    'import { choose as first } from "./repeated-source.mjs";',
    'import { choose as second } from "./repeated-source.mjs?separate-evaluation";',
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'test("separate native modules cover distinct branches", () => { assert.equal(first(true), 1); assert.equal(second(false), 2); });',
  ].join("\n"));
  const result = run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const lcov = readFileSync(report, "utf8");
  const records = lcov.split("end_of_record").filter(record => record.includes("SF:tools/dev/repeated-source.mjs\n"));
  assert.ok(records.length >= 1, "original measured source must survive");
  assert.ok(records.some(record => /DA:2,[1-9]/.test(record)), "positive branch must remain measured");
  assert.ok(records.some(record => /DA:3,[1-9]/.test(record)), "negative branch must remain measured");
  assert.match(result.stdout, /scanner_owns_aggregation=true/);
}));

test("project discovery refuses an ancestor junction that escapes the owner root", (t) => fixture(({ root }) => {
  const external = join(root, "external-owner");
  mkdirSync(join(external, "customer"), { recursive: true });
  writeFileSync(join(external, "customer", "external.test.mjs"), "export {};");
  try {
    symlinkSync(external, join(root, "apps"), "junction");
  } catch (error) {
    if (["EPERM", "EACCES", "ENOTSUP"].includes(error.code)) return t.skip("source links unavailable");
    throw error;
  }
  assert.throws(() => discoverNodeSourceTests(root, join(root, "apps", "customer")), /UNSCANNED_SOURCE_LINK apps/);
}));

test("a project path outside the supplied checkout is never admitted", () => fixture(({ root, add }) => {
  const file = add("real.test.mjs");
  const actualProject = dirname(file);
  assert.throws(() => discoverNodeSourceTests(join(root, "different-checkout"), actualProject), /SOURCE_SCOPE_OUTSIDE_CHECKOUT/);
}));

test("case-variant test names cannot silently bypass admitted runner format", () => fixture(({ root, folder, add }) => {
  add("nested/candidate.test.MJS");
  assert.throws(() => discoverNodeSourceTests(root, folder), /UNSUPPORTED_SOURCE_TEST_FORMAT/);
}));

test("a competing full coverage invocation cannot invalidate or publish the active writer's report", () => coverageFixture(({ root, add, report, run }) => {
  add("tools/dev/competing.test.mjs", [
    'import assert from "node:assert/strict";',
    'import { spawnSync } from "node:child_process";',
    'import test from "node:test";',
    'test("active writer excludes competing full run", () => {',
    '  if (process.env.NESTED_COVERAGE_ATTEMPT === "1") return;',
    '  const env = { ...process.env, NESTED_COVERAGE_ATTEMPT: "1" };',
    '  delete env.NODE_TEST_CONTEXT;',
    '  delete env.NODE_V8_COVERAGE;',
    '  const result = spawnSync(process.execPath, ["tools/dev/run-coverage.mjs"], { cwd: process.cwd(), env, encoding: "utf8", timeout: 30000 });',
    '  assert.equal(result.status, 1, result.stdout + result.stderr);',
    '  assert.match(result.stderr, /COVERAGE_WRITER_BUSY/);',
    '});',
  ].join("\n"));
  const result = run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(readFileSync(report, "utf8"), /SF:tools\/mobile\/verify-app-identity\.mjs/);
  assert.deepEqual(readdirSync(join(root, "coverage")), ["lcov.info"]);
}));

test("a redirected coverage directory is rejected without altering its destination", (t) => coverageFixture(({ root, report, run }) => {
  const outside = mkdtempSync(join(tmpdir(), "bthwani-coverage-outside-"));
  try {
    const sentinel = join(outside, "lcov.info");
    writeFileSync(sentinel, "PROTECTED_EXTERNAL_REPORT");
    rmSync(join(root, "coverage"), { recursive: true });
    try {
      symlinkSync(outside, join(root, "coverage"), "junction");
    } catch (error) {
      if (["EPERM", "EACCES", "ENOTSUP"].includes(error.code)) return t.skip("source links unavailable");
      throw error;
    }
    const result = run();
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /COVERAGE_DIRECTORY_UNSAFE/);
    assert.equal(readFileSync(sentinel, "utf8"), "PROTECTED_EXTERNAL_REPORT");
    assert.equal(readFileSync(report, "utf8"), "PROTECTED_EXTERNAL_REPORT");
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
}));


test("source changed by a passing native test invalidates LCOV before publication", () => coverageFixture(({add,report,run})=>{
  add("tools/dev/change.test.mjs",[
    'import test from "node:test";',
    'import {writeFileSync} from "node:fs";',
    'test("change authored file",()=>writeFileSync("tools/mobile/verify-app-identity.mjs","export const measured = 2;\\n"));',
  ].join("\n"));
  const result=run();
  assert.equal(result.status,1,result.stdout+result.stderr);
  assert.match(result.stderr,/TEST_SOURCE_CHANGED_DURING_EXECUTION/);
  assert.doesNotMatch(result.stdout + result.stderr, /^(?:NATIVE_NODE_TEST_EXECUTION_PASS|REAL_SOURCE_LCOV_PASS)(?:\s|$)/m);
  assert.equal(existsSync(report),false);
}));
test("ignored tests cannot be executed or silently admitted as candidate evidence", () => coverageFixture(({add,report,run})=>{
  add("tools/dev/ignored.test.mjs",'throw new Error("IGNORED_EXECUTED");');
  const result=run();
  assert.equal(result.status,1,result.stdout+result.stderr);
  assert.match(result.stderr,/TEST_SOURCE_NOT_ADMITTED tools\/dev\/ignored.test.mjs/);
  assert.doesNotMatch(result.stdout+result.stderr,/IGNORED_EXECUTED/);
  assert.equal(existsSync(report),false);
}));

test("native LCOV does not expose an intermediate pathname to executing tests", () => coverageFixture(({ add, report, run }) => {
  add("tools/dev/no-native-path.test.mjs", [
    'import assert from "node:assert/strict";',
    'import { existsSync } from "node:fs";',
    'import test from "node:test";',
    'test("native report stays on inherited pipe", () => assert.equal(existsSync("coverage/.lcov-running/native.lcov"), false, "unsafe native reporter path exposed"));',
  ].join("\n"));
  const result = run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(readFileSync(report, "utf8"), /SF:tools\/mobile\/verify-app-identity\.mjs/);
}));

test("native outcome admission rejects skipped, todo and empty suites without publishing coverage", () => coverageFixture(({ add, report, run }) => {
  const imports = [
    'import "../mobile/verify-app-identity.mjs";',
    'import "../mobile/define-bthwani-expo-app.cjs";',
    'import "../../packages/design-system/src/semantics/themes.ts";',
    'import test from "node:test";',
  ].join("\n");
  for (const body of ['test.skip("optional", () => {});', 'test.todo("planned");', "export {};"]) {
    add("tools/dev/measure.test.mjs", imports + "\n" + body);
    const result = run();
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /NATIVE_NODE_TEST_(?:EXECUTION_(?:EMPTY|INCOMPLETE)|SKIPPED|TODO)/);
    assert.equal(existsSync(report), false);
  }
  add("tools/dev/measure.test.mjs", imports + '\ntest("executed", () => {}); test.skip("optional", () => {});');
  const mixed = run();
  assert.equal(mixed.status, 1, mixed.stdout + mixed.stderr);
  assert.match(mixed.stderr, /NATIVE_NODE_TEST_SKIPPED/);
  assert.equal(existsSync(report), false);
}));

test("operator runtime cannot accept an all-skipped or empty suite", () => coverageFixture(({ add, report, run }) => {
  for (const body of ['import test from "node:test"; test.skip("optional", () => {});', "export {};"]) {
    add("tests/operator-runtime/only.test.mjs", body);
    const result = run("--operator-runtime");
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /NATIVE_NODE_TEST_(?:EXECUTION_(?:EMPTY|INCOMPLETE)|SKIPPED|TODO)/);
    assert.doesNotMatch(result.stdout, /OPERATOR_RUNTIME_TESTS_PASS/);
    assert.equal(readFileSync(report, "utf8"), "STALE_REPORT");
  }
}));

test("Windows native source and Web smoke safety require every owner and exclude local Graphify", () => coverageFixture(({ root, add, report, run }) => {
  const expected = [
    "apps/customer/src/features/cart/cart-transport.test.mjs",
    "tools/dev/git-hooks.test.mjs",
    "tools/dev/live-development.test.mjs",
    "tools/dev/operator-ssr-document.test.mjs",
    "tools/dev/source-snapshot.test.mjs",
    "tools/dev/web-document.test.mjs",
    "tools/dev/web-http.test.mjs",
    "tools/dev/web-smoke-environment.test.mjs",
    "tools/mobile/expo-spa-document.test.mjs",
    "tools/mobile/verify-expo-web-http.test.mjs",
    "tools/security/verify-secrets.test.mjs",
  ];
  const local = "tools/dev/graphify-local.test.mjs";
  for (const file of expected) add(file, 'import test from "node:test"; test("required Windows owner", () => {});');
  add(local, 'throw new Error("GRAPHIFY_MUST_NOT_RUN");');
  assert.deepEqual(discoverWindowsPlatformTests(root), expected);
  rmSync(join(root, local));
  assert.deepEqual(discoverWindowsPlatformTests(root), expected);
  for (const file of expected) {
    const target = join(root, file);
    rmSync(target);
    assert.throws(() => discoverWindowsPlatformTests(root), { message: `WINDOWS_PLATFORM_TEST_MISSING ${file}` });
    add(file, 'import test from "node:test"; test("required Windows owner", () => {});');
    assert.deepEqual(discoverWindowsPlatformTests(root), expected);
  }
  const result = run("--windows-platform");
  if (process.platform === "win32") {
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /WINDOWS_PLATFORM_TESTS_PASS files=11 powershell_coverage=NOT_MEASURED/);
  } else {
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /Windows platform tests require Windows/);
  }
  assert.equal(readFileSync(report, "utf8"), "STALE_REPORT");
}));

test("native outcome never reports PASS for mixed success and failure", () => coverageFixture(({ add, report, run }) => {
  for (const failure of [
    'test("failed", () => { throw new Error("fixture failure"); });',
    'test("cancelled", { signal: AbortSignal.timeout(10) }, async () => { await new Promise(resolve => setTimeout(resolve, 100)); });',
  ]) {
    add("tools/dev/mixed.test.mjs", [
      'import test from "node:test";',
      'test("passed", () => {});',
      failure,
    ].join("\n"));
    const result = run();
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /Error: NATIVE_NODE_TEST_FAILED (?:failed|cancelled)/);
    assert.doesNotMatch(result.stdout + result.stderr, /^(?:NATIVE_NODE_TEST_EXECUTION_PASS|REAL_SOURCE_LCOV_PASS)(?:\s|$)/m);
    assert.equal(existsSync(report), false);
  }
}));

test("publication cleanup failure never publishes evidence or removes unknown work", () => coverageFixture(({ root, add, report, run }) => {
  add("tools/dev/cleanup.test.mjs", [
    'import test from "node:test";',
    'import { writeFileSync } from "node:fs";',
    'test("leave unexpected reservation entry", () => writeFileSync("coverage/.lcov-running/unknown", "preserve"));',
  ].join("\n"));
  const result = run();
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /ENOTEMPTY/);
  assert.doesNotMatch(result.stdout + result.stderr, /^(?:NATIVE_NODE_TEST_EXECUTION_PASS|REAL_SOURCE_LCOV_PASS)(?:\s|$)/m);
  assert.equal(existsSync(report), false, "failed publication must not leave a report");
  assert.equal(readFileSync(join(root, "coverage/.lcov-running/unknown"), "utf8"), "preserve");
}));

test("late cleanup failure withdraws only the report created by this invocation", () => coverageFixture(({ root, add, report, runFrom }) => {
  const preload = add("tools/dev/late-publication.mjs", [
    'import fs from "node:fs";',
    'import { syncBuiltinESMExports } from "node:module";',
    'import { join } from "node:path";',
    'const link = fs.linkSync;',
    'fs.linkSync = (source, target) => {',
    '  link(source, target);',
    '  if (target === join(process.cwd(), "coverage", "lcov.info")) {',
    '    fs.writeFileSync(join(process.cwd(), "coverage", ".lcov-running", "late"), "preserve", { flag: "wx" });',
    '  }',
    '};',
    'syncBuiltinESMExports();',
  ].join("\n"));
  const result = runFrom(root, [], preload);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /ENOTEMPTY/);
  assert.doesNotMatch(result.stdout + result.stderr, /^(?:NATIVE_NODE_TEST_EXECUTION_PASS|REAL_SOURCE_LCOV_PASS)(?:\s|$)/m);
  assert.equal(existsSync(report), false);
  assert.equal(readFileSync(join(root, "coverage/.lcov-running/late"), "utf8"), "preserve");
}));

test("a report created by another writer during native execution is preserved", () => coverageFixture(({ root, add, report, run }) => {
  add("tools/dev/conflict.test.mjs", [
    'import test from "node:test";',
    'import { writeFileSync } from "node:fs";',
    'test("independent report publication", () => writeFileSync("coverage/lcov.info", "foreign", { flag: "wx" }));',
  ].join("\n"));
  const result = run();
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /COVERAGE_REPORT_CONFLICT/);
  assert.doesNotMatch(result.stdout, /^REAL_SOURCE_LCOV_PASS/m);
  assert.equal(readFileSync(report, "utf8"), "foreign");
  assert.deepEqual(readdirSync(join(root, "coverage")), ["lcov.info"]);
}));

test("native reporter admits only a complete and consistent native TestsStream", () => fixture(({ folder, add }) => {
  const passing = add("native-pass.test.mjs", 'import test, { describe } from "node:test"; describe("suite", () => { test("first", () => {}); test("second", () => {}); });');
  const failing = add("native-fail.test.mjs", [
    'import test from "node:test";',
    'test("failed", () => { throw new Error("intentional"); });',
    'test.todo("todo");',
    'test.skip("skipped", () => {});',
  ].join("\n"));
  const script = [
    'import assert from "node:assert/strict";',
    'import { run } from "node:test";',
    'import reporter from ' + JSON.stringify(new URL("./run-coverage.mjs", import.meta.url).href) + ';',
    'const [file, scenario] = process.argv.slice(2);',
    'const events = [];',
    'for await (const event of run({ files: [file], isolation: "process", execArgv: [] })) events.push(event);',
    'process.env.BTHWANI_NATIVE_TEST_FILES = JSON.stringify([file]);',
    'const collect = async source => { let output = ""; for await (const chunk of reporter(source)) output += chunk; return output; };',
    'if (scenario === "failed") {',
    '  await assert.rejects(collect(events), /NATIVE_NODE_TEST_FAILED failed/);',
    '} else {',
    '  assert.equal(events.filter(event => event.type === "test:fail").length, 0, JSON.stringify(events.filter(event => event.type === "test:fail")));',
    '  const final = events.find(event => event.type === "test:summary" && event.data.file === undefined);',
    '  assert.ok(final, "native cumulative summary");',
    '  assert.match(await collect(events), /NATIVE_NODE_TEST_SUMMARY files=1 tests=2/);',
    '  await assert.rejects(collect(events.filter(event => event !== final)), /NATIVE_NODE_TEST_SUMMARY_MISSING/);',
    '  await assert.rejects(collect([...events, final]), /NATIVE_NODE_TEST_DUPLICATE_SUMMARY/);',
    '  await assert.rejects(collect(events.map(event => event === final ? { ...event, data: { ...event.data, success: false } } : event)), /NATIVE_NODE_TEST_SUMMARY_FAILED/);',
    '  await assert.rejects(collect(events.filter(event => !(event.type === "test:pass" && event.data.name === "first"))), /NATIVE_NODE_TEST_EXECUTION_INCOMPLETE/);',
    '  process.env.BTHWANI_NATIVE_TEST_FILES = JSON.stringify([file + ".other"]);',
    '  await assert.rejects(collect(events), /NATIVE_NODE_TEST_UNEXPECTED_FILE/);',
    '}',
  ].join("\n");
  const probe = add("native-stream-probe.mjs", script);
  for (const [file, scenario] of [[passing, "passed"], [failing, "failed"]]) {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, [probe, file, scenario],
      { cwd: folder, env, encoding: "utf8", timeout: 30000 });
    assert.equal(result.status, 0, result.stdout + result.stderr);
  }
}));

test("a failed final readback withdraws its own report before releasing the reservation", () => coverageFixture(({ root, add, report, runFrom }) => {
  const preload = add("tools/dev/readback-failure.mjs", [
    'import fs from "node:fs";',
    'import { syncBuiltinESMExports } from "node:module";',
    'import { join } from "node:path";',
    'const target = join(process.cwd(), "coverage", "lcov.info");',
    'const link = fs.linkSync, open = fs.openSync;',
    'let linked = false;',
    'fs.linkSync = (source, destination) => { link(source, destination); if (destination === target) linked = true; };',
    'fs.openSync = (file, ...args) => {',
    '  if (linked && file === target) throw Object.assign(new Error("injected final readback failure"), { code: "EIO" });',
    '  return open(file, ...args);',
    '};',
    'syncBuiltinESMExports();',
  ].join("\n"));
  const result = runFrom(root, [], preload);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /injected final readback failure/);
  assert.doesNotMatch(result.stdout + result.stderr, /^(?:NATIVE_NODE_TEST_EXECUTION_PASS|REAL_SOURCE_LCOV_PASS)(?:\s|$)/m);
  assert.equal(existsSync(report), false, "withdraw own failed publication while the reservation is held");
  assert.deepEqual(readdirSync(join(root, "coverage")), []);
}));

test("a replaced report is preserved when ownership cannot be proven", () => coverageFixture(({ root, add, report, runFrom }) => {
  const preload = add("tools/dev/report-replacement.mjs", [
    'import fs from "node:fs";',
    'import { syncBuiltinESMExports } from "node:module";',
    'import { join } from "node:path";',
    'const link = fs.linkSync;',
    'fs.linkSync = (source, target) => {',
    '  link(source, target);',
    '  if (target === join(process.cwd(), "coverage", "lcov.info")) {',
    '    fs.renameSync(target, target + ".displaced");',
    '    fs.writeFileSync(target, "foreign", { flag: "wx" });',
    '  }',
    '};',
    'syncBuiltinESMExports();',
  ].join("\n"));
  const result = runFrom(root, [], preload);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /COVERAGE_PUBLICATION_ROLLBACK_FAILED/);
  assert.match(result.stderr, /COVERAGE_ENTRY_CHANGED/);
  assert.doesNotMatch(result.stdout, /^REAL_SOURCE_LCOV_PASS/m);
  assert.equal(readFileSync(report, "utf8"), "foreign");
  assert.match(readFileSync(report + ".displaced", "utf8"), /SF:tools\/mobile\/verify-app-identity\.mjs/);
  assert.equal(existsSync(join(root, "coverage/.lcov-running")), false);
}));
