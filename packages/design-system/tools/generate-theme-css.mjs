import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { generateThemeCss } from "../src/web/css-projection.ts";

const target = new URL("../theme.css", import.meta.url);
const render = () => "/* Auto-generated from @bthwani/design-system. Do not edit manually. */\n" + generateThemeCss();

// One exact artifact invariant for both the standalone quality check and
// the design package's complete native source-test suite.
export function verifyGeneratedThemeCss() {
  assert.ok(readFileSync(target, "utf8") === render(), "THEME_CSS_CHECK=FAIL");
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv.includes("--check")) {
    verifyGeneratedThemeCss();
    console.log("THEME_CSS_CHECK=PASS");
  } else {
    writeFileSync(target, render(), "utf8");
    console.log("Wrote " + target.pathname);
  }
}
