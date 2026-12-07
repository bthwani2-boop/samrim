// Shared isolated presentation worker environment admission, independent of renderer and HTTP.
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";

// Presentation-only smoke hosts must never inherit owner credentials, activation,
// proxy, Node preload, or other application configuration from the invoking shell.
const hostEnvironment = new Set([
  "PATH", "SYSTEMROOT", "WINDIR", "SYSTEMDRIVE", "COMSPEC", "PATHEXT",
  "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
  "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "LANG", "LC_ALL", "TZ",
  "CI", "TERM", "COLORTERM", "NO_COLOR", "FORCE_COLOR", "NUMBER_OF_PROCESSORS",
]);

// libuv on Windows copies missing required_vars from the parent into the
// child environment block. Explicit empty entries prevent inheritance of
// the unneeded account/domain metadata without admitting arbitrary values.
// https://github.com/libuv/libuv/blob/v1.52.1/src/win/process.c
const windowsBlankEnvironment = ["HOMEDRIVE", "HOMEPATH", "LOGONSERVER", "USERDOMAIN", "USERNAME"];

export function isolatedWebEnvironment(source = process.env, mode = "production") {
  assert.ok(mode === "production" || mode === "development", "Unknown Web smoke mode");
  const environment = Object.fromEntries(Object.entries(source).filter(([name, value]) =>
    hostEnvironment.has(name.toUpperCase()) && typeof value === "string"));
  if (process.platform === "win32") {
    for (const name of windowsBlankEnvironment) environment[name] = "";
  }
  // Node propagates NODE_V8_COVERAGE even when omitted from a child env.
  // An explicit empty value prevents the isolated host from joining that coverage run.
  return { ...environment, NODE_V8_COVERAGE: "", NODE_ENV: mode, NEXT_TELEMETRY_DISABLED: "1",
    EXPO_NO_TELEMETRY: "1", EXPO_NO_DOTENV: "1" };
}

export function assertIsolatedWebEnvironment(source, mode = "production") {
  const expected = isolatedWebEnvironment(source, mode);
  assert.deepEqual(new Set(Object.keys(source)), new Set(Object.keys(expected)),
    "Web smoke worker environment is not isolated");
  for (const [name, value] of Object.entries(expected)) {
    assert.ok(source[name] === value, "Invalid isolated Web smoke setting: " + name);
  }
}

const webEnvironmentFiles = new Set([
  ".env", ".env.local", ".env.production", ".env.production.local",
  ".env.development", ".env.development.local", ".env.test", ".env.test.local",
]);

export function assertNoWebEnvironmentFiles(app) {
  // Enumerate the directory once. Missing or unreadable directories fail
  // closed; dangling links and nonregular entries cannot masquerade as absence.
  for (const entry of readdirSync(app)) {
    const name = process.platform === "win32" ? entry.toLowerCase() : entry;
    assert.ok(!webEnvironmentFiles.has(name), "Owner-connected environment file is not admitted to isolated Web smoke: " + entry);
  }
}
