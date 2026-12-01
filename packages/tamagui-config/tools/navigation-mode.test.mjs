import assert from "node:assert/strict";
import { test } from "node:test";
import { usesDesktopNavigation } from "../src/navigation-mode.ts";

test("only finite wide web viewports use desktop navigation", () => {
  for (const width of [1024, 1024.5, 1440, 1920]) {
    assert.equal(usesDesktopNavigation("web", width), true);
  }
  for (const width of [0, 360, 1023, 1023.999, NaN, Infinity, -Infinity]) {
    assert.equal(usesDesktopNavigation("web", width), false);
  }
  for (const platform of ["android", "ios", "windows", "macos", "unknown"]) {
    assert.equal(usesDesktopNavigation(platform, 1920), false);
  }
});
