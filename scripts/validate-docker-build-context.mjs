import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const dockerignorePath = path.join(root, ".dockerignore");
const dockerignore = fs.readFileSync(dockerignorePath, "utf8");
const required = ["secrets/", ".env.*", "*.pem"];
const lines = dockerignore.split(/\r?\n/).map((s) => s.trim());
const missing = required.filter((p) => !lines.includes(p));
if (missing.length) {
  console.error("Missing required .dockerignore patterns:", missing.join(", "));
  process.exit(1);
}
console.log(".dockerignore required patterns: OK");

const secretsDir = path.join(root, "secrets");
const sentinelName = `.ctx-sentinel-${process.pid}-${Date.now()}.tmp`;
const sentinelPath = path.join(secretsDir, sentinelName);
const dockerfile = `FROM scratch\nCOPY secrets/${sentinelName} /__sentinel__\n`;

let createdDir = false;
let createdSentinel = false;
let imageId = "";

function cleanup() {
  if (imageId) {
    spawnSync("docker", ["rmi", "-f", imageId], { encoding: "utf8" });
  }
  if (createdSentinel) {
    try { fs.unlinkSync(sentinelPath); } catch {}
  }
  if (createdDir) {
    try { fs.rmdirSync(secretsDir); } catch {}
  }
}

try {
  if (!fs.existsSync(secretsDir)) {
    fs.mkdirSync(secretsDir, { recursive: true });
    createdDir = true;
  } else if (!fs.statSync(secretsDir).isDirectory()) {
    console.error("FAIL: secrets path exists but is not a directory.");
    process.exit(1);
  }

  // Create sentinel only for this validation run.
  fs.writeFileSync(sentinelPath, "docker-build-context-sentinel\n", { encoding: "utf8", flag: "wx" });
  createdSentinel = true;

  const r = spawnSync("docker", ["build", "-q", "-f", "-", "."], {
    input: dockerfile,
    encoding: "utf8",
    cwd: root,
  });
  const out = ((r.stdout || "") + "\n" + (r.stderr || "")).trim();
  imageId = (r.stdout || "").trim().split(/\s+/).pop() || "";

  if (r.status === 0) {
    console.error("FAIL: docker build succeeded; secrets sentinel was copied into build context (secrets/ not excluded).");
    process.exit(1);
  }

  // Expected: COPY fails because .dockerignore excludes secrets/ (sentinel not in context).
  // Not acceptable: failure because secrets dir/file was "missing" for unrelated reason before we created it.
  const notInContext = /not found|failed to calculate checksum|no such file or directory|file not found/i.test(out);
  const mentionsSentinel = out.includes(sentinelName) || /secrets\//i.test(out);
  if (!notInContext || !mentionsSentinel) {
    console.error("FAIL: docker build failed for an unexpected reason (cannot prove .dockerignore exclusion).");
    console.error(out);
    process.exit(1);
  }

  console.log(`Docker build-context exclusion for secrets/: OK (sentinel ${sentinelName} was not available to COPY).`);
} finally {
  cleanup();
}
