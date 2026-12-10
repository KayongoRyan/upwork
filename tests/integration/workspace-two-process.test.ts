/* eslint-disable @typescript-eslint/no-explicit-any */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const worker = path.join(repoRoot, "tests", "integration", "workers", "portal-store-worker.ts");
const tsxCli = path.join(repoRoot, "node_modules", "tsx", "dist", "cli.mjs");

function runWorker(cmd: string, payload: any, env: Record<string, string>) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, [tsxCli, "--tsconfig", path.join(repoRoot, "tsconfig.json"), worker, cmd, JSON.stringify(payload ?? {})], {
      cwd: repoRoot,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += String(d)));
    child.stderr.on("data", (d) => (stderr += String(d)));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function parseLastJson(stdout: string) {
  const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try { return JSON.parse(lines[i]); } catch {}
  }
  throw new Error(`No JSON output: ${stdout}`);
}

describe("two genuinely independent store instances (separate processes)", () => {
  let mongod: MongoMemoryServer | null = null;
  let uri = "";
  let dbPath = "";

  beforeAll(async () => {
    dbPath = fs.mkdtempSync(path.join(os.tmpdir(), "cpmis-two-proc-"));
    mongod = await MongoMemoryServer.create({
      instance: { port: 0, ip: "127.0.0.1", dbPath, storageEngine: "wiredTiger" },
    });
    uri = mongod.getUri();
  }, 120000);

  afterAll(async () => {
    await mongod?.stop().catch(() => {});
    try { fs.rmSync(dbPath, { recursive: true, force: true }); } catch {}
  });

  it("commits from separate processes and both see shared revision/state", async () => {
    const env = { MONGODB_URI: uri };

    // Process A: initialize/read
    const a0 = await runWorker("read", {}, env);
    expect(a0.code).toBe(0);
    const a0j = parseLastJson(a0.stdout);
    expect(a0j.ok).toBe(true);
    expect(a0j.revision).toBeGreaterThanOrEqual(1);

    // Process B: independent process writes
    const b = await runWorker("add-project", { id: "p-proc-b", name: "From B" }, env);
    expect(b.code).toBe(0);
    const bj = parseLastJson(b.stdout);
    expect(bj.ok).toBe(true);
    expect(bj.projectIds).toContain("p-proc-b");

    // Process A again (fresh process) sees B's write
    const a1 = await runWorker("read", {}, env);
    expect(a1.code).toBe(0);
    const a1j = parseLastJson(a1.stdout);
    expect(a1j.projectIds).toContain("p-proc-b");
    expect(a1j.revision).toBe(bj.revision);
  }, 120000);

  it("stale independent process conflicts then retries with freshly loaded state", async () => {
    const env = { MONGODB_URI: uri };
    const readyFile = path.join(dbPath, "stale-ready.txt");
    const goFile = path.join(dbPath, "stale-go.txt");
    try { fs.unlinkSync(readyFile); } catch {}
    try { fs.unlinkSync(goFile); } catch {}

    // Process A: loads state and holds it stale, waiting for go signal.
    const staleProc = runWorker("add-project-stale", { id: "p-stale-a", name: "Stale A", readyFile, goFile }, env);

    // Wait until A has loaded its stale state.
    const start = Date.now();
    while (!fs.existsSync(readyFile)) {
      if (Date.now() - start > 30000) throw new Error("stale worker did not become ready");
      await new Promise((r) => setTimeout(r, 50));
    }

    // Process B commits while A is stale.
    const b = await runWorker("add-project", { id: "p-fresh-b", name: "Fresh B" }, env);
    expect(b.code).toBe(0);
    const bj = parseLastJson(b.stdout);
    expect(bj.ok).toBe(true);
    expect(bj.projectIds).toContain("p-fresh-b");

    // Let A proceed; it should detect stale revision/conflict and retry with fresh state.
    fs.writeFileSync(goFile, "go");
    const a = await staleProc;
    expect(a.code).toBe(0);
    const aj = parseLastJson(a.stdout);
    expect(aj.ok).toBe(true);
    expect(aj.staleRevision).toBeLessThan(bj.revision);
    expect(aj.projectIds).toContain("p-fresh-b");
    expect(aj.projectIds).toContain("p-stale-a");

    // Fresh read sees both.
    const r = await runWorker("read", {}, env);
    const rj = parseLastJson(r.stdout);
    expect(rj.projectIds).toContain("p-fresh-b");
    expect(rj.projectIds).toContain("p-stale-a");
  }, 120000);

  it("executes simultaneous writes against the same project and different records", async () => {
    const env = { MONGODB_URI: uri };
    // Pick an existing project from seed.
    const base = parseLastJson((await runWorker("read", {}, env)).stdout);
    const projectId = base.projectIds[0];
    expect(projectId).toBeTruthy();

    const readyA = path.join(dbPath, "sim-a-ready.txt");
    const readyB = path.join(dbPath, "sim-b-ready.txt");
    const go = path.join(dbPath, "sim-go.txt");
    for (const f of [readyA, readyB, go]) try { fs.unlinkSync(f); } catch {}

    // Two independent processes load the same state/revision, then pause.
    const procA = runWorker("create-task-stale", { id: "task-sim-a", projectId, title: "Sim A", readyFile: readyA, goFile: go }, env);
    const procB = runWorker("create-task-stale", { id: "task-sim-b", projectId, title: "Sim B", readyFile: readyB, goFile: go }, env);

    const start = Date.now();
    while (!(fs.existsSync(readyA) && fs.existsSync(readyB))) {
      if (Date.now() - start > 30000) throw new Error("sim workers not ready");
      await new Promise((r) => setTimeout(r, 50));
    }

    // Release both at once: simultaneous writes, same project, different task records.
    fs.writeFileSync(go, "go");
    const [a, b] = await Promise.all([procA, procB]);
    expect(a.code).toBe(0);
    expect(b.code).toBe(0);
    const aj = parseLastJson(a.stdout);
    const bj = parseLastJson(b.stdout);
    expect(aj.ok).toBe(true);
    expect(bj.ok).toBe(true);

    // Both different records must exist after CAS conflict/retry resolution.
    const final = parseLastJson((await runWorker("read", {}, env)).stdout);
    expect(final.taskIds).toContain("task-sim-a");
    expect(final.taskIds).toContain("task-sim-b");
  }, 120000);
});


