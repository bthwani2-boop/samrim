import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

test("every Captain page uses its descriptive title for Expo SSR and focused Web navigation", () => {
  const app = new URL("../../app/", import.meta.url);
  const routes = readdirSync(app, { recursive: true }).map(name => name.replaceAll("\\", "/"))
    .filter(name => name.endsWith(".tsx") && !/(^|\/)[_+][^/]+\.tsx$/.test(name));
  assert.ok(routes.includes("index.tsx") && routes.includes("join.tsx"));
  const titles = new Set();
  for (const route of routes) {
    const source = readFileSync(new URL(route, app), "utf8");
    const title = source.match(/const pageTitle = "([^"]+)";/)?.[1];
    assert.ok(title?.startsWith("بثواني — "), `${route}: descriptive title missing`);
    assert.ok(!titles.has(title), `${route}: duplicate title`);
    titles.add(title);
    assert.match(source, /import \{ WebDocumentTitle \} from "@bthwani\/tamagui-config\/navigation";/, route);
    assert.match(source, /export function generateMetadata\(\): Metadata \{\s*return \{ title: pageTitle \};\s*\}/, route);
    assert.match(source, /<WebDocumentTitle title=\{pageTitle\} \/>/, route);
  }
});
