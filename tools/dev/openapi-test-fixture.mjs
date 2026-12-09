import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const cli = path.join(root, "node_modules", "@redocly", "cli", "bin", "cli.js");

// Use native OpenAPI resolution rather than assuming definitions live in the root YAML.
export function readBundledContract(owner) {
  const entry = path.join(root, "services", owner, "contracts", "openapi", owner + ".openapi.yaml");
  return JSON.parse(execFileSync(process.execPath, [cli, "bundle", entry, "--ext", "json"], {
    cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30000, maxBuffer: 16 * 1024 * 1024,
  }));
}
