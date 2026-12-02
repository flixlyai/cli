import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
const allowed = new Set([".gitignore", ".github/workflows/ci.yml", "package.json", "package-lock.json", "README.md", "LICENSE", "SECURITY.md", "CONTRIBUTING.md", "scripts/check-public.mjs", "src/cli.mjs", "test/cli.test.ts", "test/security.test.ts", "bin/flixly-mcp.mjs", "test/bridge.test.mjs"]);
const paths = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean);
if (!paths.length) throw new Error("Stage the public file allowlist before checking.");
for (const path of paths) {
  if (!allowed.has(path)) throw new Error("Unreviewed publication path: " + path);
  const body = readFileSync(path, "utf8");
  const patterns = [new RegExp("/Users/" + "[A-Za-z]"), new RegExp("/home/" + "[A-Za-z]"), /gh[pousr]_[A-Za-z0-9]{30,}/, /flx_(?:live|test)_[A-Za-z0-9_-]{32,}/, /sk_(?:live|test)_[A-Za-z0-9]{20,}/, /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/];
  if (patterns.some((pattern) => pattern.test(body))) throw new Error("Potential private data in " + path + "; inspect locally.");
}
console.log("Checked " + paths.length + " allowlisted public files.");
