// Checks everything Git would share for secrets: `pnpm run scan:secrets`
//   1. gitleaks looks for anything that has the shape of a key or password
//   2. we look for the real passwords from .env and for private keys
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const GITLEAKS = "ghcr.io/gitleaks/gitleaks:v8.30.1";
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
// Files in Git, and new files that `git add` would include
const files = git("ls-files", "-z", "--cached", "--others", "--exclude-standard").split("\0").filter((f) => f && existsSync(join(root, f)));

const env = existsSync(join(root, ".env")) ? readFileSync(join(root, ".env"), "utf8") : "";
const secrets = [...env.matchAll(/^([A-Z0-9_]*(?:PASSWORD|PASS|SECRET|TOKEN))=(.{8,}?)\r?$/gm)].map(([, name, value]) => ({ name, value }));
const problems = [];
for (const file of files) {
  const text = readFileSync(join(root, file), "latin1");
  // Print the name of the secret, never its value.
  for (const { name, value } of secrets) if (text.includes(value)) problems.push(`${file} contains ${name} from .env`);
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----\s+[A-Za-z0-9+/]/.test(text)) problems.push(`${file} contains a private key`);
}

const copy = mkdtempSync(join(tmpdir(), "aqua-scan-"));
let leaks;
try {
  for (const file of files) cpSync(join(root, file), join(copy, file));
  const scan = (folder, mode) =>
    spawnSync("docker", ["run", "--rm", "--network", "none", "-e", "GIT_CONFIG_COUNT=1", "-e", "GIT_CONFIG_KEY_0=safe.directory", "-e", "GIT_CONFIG_VALUE_0=/scan", "-v", `${folder}:/scan:ro`, GITLEAKS, mode, "/scan", "--redact", "--no-banner"], { stdio: "inherit" });
  leaks = scan(copy, "dir");
  // Old commits count too: a deleted secret can still be read there.
  const hasCommits = spawnSync("git", ["rev-parse", "--verify", "HEAD"], { cwd: root, stdio: "ignore" }).status === 0;
  if (leaks.status === 0 && hasCommits) leaks = scan(root, "git");
} finally {
  rmSync(copy, { recursive: true, force: true });
}

for (const problem of problems) console.error(`SECRET FOUND: ${problem}`);
if (leaks.error) console.error("Docker was not found. Is Docker Desktop running?");
if (problems.length > 0 || leaks.status !== 0) {
  console.error("Do not commit or publish before this is fixed.");
  process.exit(1);
}
console.log(`No secrets found in ${files.length} files`);
