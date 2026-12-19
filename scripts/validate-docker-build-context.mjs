import { spawnSync } from "node:child_process";
import fs from "node:fs";

const dockerignore = fs.readFileSync(".dockerignore", "utf8");
const required = ["secrets/", ".env.*", "*.pem"];
const missing = required.filter((p) => !dockerignore.split(/\r?\n/).map(s=>s.trim()).includes(p));
if (missing.length) {
  console.error("Missing required .dockerignore patterns:", missing.join(", "));
  process.exit(1);
}
console.log(".dockerignore required patterns: OK");

// Confirm secrets/ is excluded from Docker build context.
// If .dockerignore excludes secrets/, COPY must fail because the path is absent from context.
// If it unexpectedly succeeds, remove the produced image.
const dockerfile = "FROM scratch\nCOPY secrets/ /__secrets_check__/\n";
const r = spawnSync("docker", ["build", "-q", "-f", "-", "."], {
  input: dockerfile,
  encoding: "utf8",
});
const out = ((r.stdout || "") + "\n" + (r.stderr || "")).trim();
if (r.status === 0) {
  const imageId = (r.stdout || "").trim().split(/\s+/).pop();
  if (imageId) spawnSync("docker", ["rmi", "-f", imageId], { encoding: "utf8" });
  console.error("FAIL: docker build unexpectedly succeeded; secrets/ may be included in build context.");
  process.exit(1);
}
if (!/secrets|not found|failed to calculate checksum|no such file|does not exist/i.test(out)) {
  console.error("FAIL: docker build failed, but not with an expected missing-secrets error.");
  console.error(out);
  process.exit(1);
}
console.log("Docker build-context exclusion for secrets/: OK (COPY secrets/ was not available in context)");
