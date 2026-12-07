import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const css = readFileSync(new URL("./operator-shell.module.css", import.meta.url), "utf8");

const shell = readFileSync(new URL("./operator-shell.tsx", import.meta.url), "utf8");

test("public shell never inherits the desktop workspace grid", () => {
  const shared = [...css.matchAll(/^\.shell\s*\{([^}]+)\}/gm)];
  assert.equal(shared.length, 1);
  assert.match(shared[0][1], /grid-template-columns:\s*minmax\(0, 1fr\);/);
  assert.match(css, /@media \(min-width: 64rem\)\s*\{\s*\.shell:not\(\.publicShell\)\s*\{\s*grid-template-columns: 15rem minmax\(0, 1fr\);/);
});

test("compact navigation uses native Drawer with modal focus and no retired scrim", () => {
  assert.match(css, /@media \(width < 64rem\)\s*\{\s*\.sidebar\s*\{\s*display: none;/);
  assert.match(shell, /<Drawer[^>]*placement="right"[\s\S]*?focusable=\{\{ trap: true, focusTriggerAfterClose: true \}\}/s);
  assert.match(shell, /destroyOnHidden/);
  assert.match(shell, /afterOpenChange=\{open => \{[\s\S]*?menuTrigger\.current\?\.querySelector\("button"\)\?\.focus\(\)/);
  assert.match(shell, /<div className=\{styles\.mainColumn\} inert=\{sidebarOpen\}>/);
  assert.match(shell, /<aside[^>]*inert=\{sidebarOpen\}/);
  assert.match(shell, /matchMedia\("\(min-width: 64rem\)"\)/);
  assert.doesNotMatch(css, /\.mobileScrim\b|\.sidebarOpen\b|\.lockedNavigationItem\b/);
  assert.doesNotMatch(shell, /styles\.mobileScrim|styles\.sidebarOpen|styles\.lockedNavigationItem/);
});

test("both navigation surfaces use the same permission-scoped destination tree", () => {
  assert.match(shell, /const permitted = visibleWorkspaceEntries\(grants, originalOperator\)/);
  assert.match(shell, /const entries = permitted\.filter\(entry => entry\.group === group\)/);
  assert.match(shell, /<aside[^>]*>\s*\{brand\}\s*\{navigation\}/s);
  assert.match(shell, /<div className=\{styles\.drawerNavigation\}>\{navigation\}\{logout\}<\/div>/);
  assert.doesNotMatch(shell, /workspaceRegistry\.filter/);
});

test("transient verification retains the admitted workspace frame and conceals only private content", () => {
  assert.doesNotMatch(shell, /<aside[^>]*(?:hidden|inert)=\{!sessionVisible\}/s);
  assert.doesNotMatch(shell, /<div className=\{styles\.mainColumn\}[^>]*(?:hidden|inert)=\{!sessionVisible\}/s);
  assert.match(shell, /<div hidden=\{!sessionVisible\} inert=\{!sessionVisible\}[^>]*>\s*\{children\}\s*<\/div>/s);
  assert.match(shell, /!sessionVisible && <p role="status"/);
  assert.match(shell, /if \(sessionInvalidated\) return <main/);
  assert.match(shell, /signOutState !== "idle" \? \(/);
});

test("workspace shell consumes only the canonical session context", () => {
  const root = readFileSync(new URL("../../providers/operator-root.tsx", import.meta.url), "utf8");
  assert.match(shell, /const state = useOperatorSession\(\)/);
  assert.match(shell, /const grants = access\?\.grants \?\? \[\]/);
  assert.doesNotMatch(shell, /verifiedActorId|verifiedGrants/);
  assert.doesNotMatch(root, /<OperatorShell[^>]*(?:verifiedGrants|verifiedActorId|originalOperator)=/s);
});

test("session provider owns the observer and retires disabled generations", () => {
  const root = readFileSync(new URL("../../providers/operator-root.tsx", import.meta.url), "utf8");
  const provider = readFileSync(new URL("../session/operator-session-context.tsx", import.meta.url), "utf8");
  const view = readFileSync(new URL("../session/operator-owner-view.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(root, /observeOperatorWorkspace|useState\(|useEffect\(/);
  assert.match(root, /<OperatorSessionProvider enabled=\{enabled\}/);
  assert.match(provider, /<SessionScope key=\{enabled \? "enabled" : "disabled"\}/);
  assert.match(provider, /useLayoutEffect\(\(\) => \{\s*if \(!enabled\) return;\s*return observeOperatorWorkspace\(setState\)/);
  assert.match(view, /useLayoutEffect\(\(\) => \{[\s\S]*?return \(\) => controller\.abort\(\)/);
});

test("ordinary workspace navigation preserves the document, appearance and session observer", () => {
  const search = readFileSync(new URL("./operator-navigation-search.tsx", import.meta.url), "utf8");
  const dashboard = readFileSync(new URL("../workspace/home-dashboard.tsx", import.meta.url), "utf8");
  const config = readFileSync(new URL("../../../next.config.mjs", import.meta.url), "utf8");
  assert.match(shell, /<Link href=\{href\} prefetch=\{false\}/);
  assert.match(shell, /<Link href=\{activeEntry.href\}/);
  assert.match(shell, /<Link href=\{item.href\}/);
  assert.doesNotMatch(shell, /<a href=\{(?:href|activeEntry.href|item.href)\}/);
  assert.match(search, /router.push\(matches\[0\].href\)/);
  assert.match(search, /<Link[^>]*href=\{entry.href\}/);
  assert.doesNotMatch(search, /window.location.assign/);
  assert.match(dashboard, /<Link[^>]*href=\{entry.href\}/);
  assert.match(config, /source: "\/:path\*"[\s\S]*?key: "Referrer-Policy", value: "no-referrer"/);
  // Intentional session termination must still leave the authenticated document.
  assert.match(shell, /window.location.replace\("\/"\)/);
});