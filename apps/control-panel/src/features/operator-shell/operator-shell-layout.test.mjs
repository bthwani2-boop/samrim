import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const css = readFileSync(new URL("./operator-shell.module.css", import.meta.url), "utf8");

// The shared shell must default to one column. Only a non-public shell
// may acquire a sidebar column, and only above the drawer breakpoint.
test("public shell never inherits the desktop workspace grid", () => {
  const shared = [...css.matchAll(/^\.shell\s*\{([^}]+)\}/gm)];
  assert.equal(shared.length, 1);
  assert.match(shared[0][1], /grid-template-columns:\s*minmax\(0, 1fr\);/);
  const desktop = [...css.matchAll(/grid-template-columns:\s*16(?:\.5)?rem\s+minmax\(0, 1fr\);/g)];
  assert.equal(desktop.length, 1);
  assert.match(css, /@media \(width > 73rem\)\s*\{\s*\.shell:not\(\.publicShell\)\s*\{\s*grid-template-columns: 16\.5rem minmax\(0, 1fr\);/);
});

test("the vertical drawer has no superseded horizontal navigation mode", () => {
  assert.doesNotMatch(css, /@media \(width < 64rem\)/);
  assert.doesNotMatch(css, /\.groupLabel\b|\.sessionMark\b/);
  assert.match(css, /@media \(max-width: 73rem\)\s*\{\s*\.sidebar\s*\{\s*position: fixed;/);
});

const shell = readFileSync(new URL("./operator-shell.tsx", import.meta.url), "utf8");

test("transient verification retains the admitted workspace frame and conceals only private content", () => {
  assert.doesNotMatch(shell, /<aside[^>]*(?:hidden|inert)=\{!sessionVisible\}/s);
  assert.doesNotMatch(shell, /<div className=\{styles\.mainColumn\}[^>]*(?:hidden|inert)=\{!sessionVisible\}/s);
  assert.match(shell, /<div hidden=\{!sessionVisible\} inert=\{!sessionVisible\}[^>]*>\s*\{children\}\s*<\/div>/s);
  assert.match(shell, /!sessionVisible && verifiedActorId && <p role="status"/);
  assert.match(shell, /if \(sessionInvalidated\) return <main/);
  assert.match(shell, /signOutState !== "idle" \? \(/);
});
