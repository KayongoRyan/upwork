/* eslint-disable @typescript-eslint/no-explicit-any */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const worker = path.join(repoRoot, "tests", "integration", "workers", "portal-store-worker.mjs");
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

  it("handles concurrent task creation, progress updates, expenses and payments", async () => {
    const env = { MONGODB_URI: uri };
    const base = parseLastJson((await runWorker("read", {}, env)).stdout);
    const projectId = base.projectIds[0];
    expect(projectId).toBeTruthy();

    // Seed records needed for progress/payment scenarios.
    const t1 = await runWorker("create-task", { id: "task-conc-p1", projectId, title: "Progress A" }, env);
    const t2 = await runWorker("create-task", { id: "task-conc-p2", projectId, title: "Progress B" }, env);
    expect(t1.code).toBe(0); expect(t2.code).toBe(0);

    // Approved expenses for concurrent payments (different expenses, same project).
    const ePay1 = await runWorker("create-expense", { id: "exp-pay-1", projectId, description: "Pay base 1", amount: 5000, vendor: "V1", incurredDate: "2026-11-01" }, env);
    const ePay2 = await runWorker("create-expense", { id: "exp-pay-2", projectId, description: "Pay base 2", amount: 7000, vendor: "V2", incurredDate: "2026-11-02" }, env);
    expect(ePay1.code).toBe(0); expect(ePay2.code).toBe(0);
    for (const [eid, sub, dec] of [["exp-pay-1","exp-pay-1-sub","exp-pay-1-dec"],["exp-pay-2","exp-pay-2-sub","exp-pay-2-dec"]]) {
      expect((await runWorker("submit-expense", { expenseId: eid, stampId: sub }, env)).code).toBe(0);
      expect((await runWorker("decide-expense", { expenseId: eid, decision: "approved", stampId: dec, note: "ok" }, env)).code).toBe(0);
    }

    // Concurrent task creation (same project, different records).
    const taskA = runWorker("create-task-stale", { id: "task-conc-a", projectId, title: "Concurrent A", readyFile: path.join(dbPath,"tca.ready"), goFile: path.join(dbPath,"tc.go") }, env);
    const taskB = runWorker("create-task-stale", { id: "task-conc-b", projectId, title: "Concurrent B", readyFile: path.join(dbPath,"tcb.ready"), goFile: path.join(dbPath,"tc.go") }, env);
    const tStart = Date.now();
    while (!(fs.existsSync(path.join(dbPath,"tca.ready")) && fs.existsSync(path.join(dbPath,"tcb.ready")))) { if (Date.now()-tStart>30000) throw new Error("task workers not ready"); await new Promise(r=>setTimeout(r,50)); }
    fs.writeFileSync(path.join(dbPath,"tc.go"), "go");
    const [ta,tb] = await Promise.all([taskA, taskB]);
    expect(ta.code).toBe(0); expect(tb.code).toBe(0);
    expect(parseLastJson(ta.stdout).ok).toBe(true); expect(parseLastJson(tb.stdout).ok).toBe(true);

    // Concurrent progress updates (different task records, same project).
    for (const f of ["pa.ready","pb.ready","p.go"]) try { fs.unlinkSync(path.join(dbPath,f)); } catch {}
    const pA = runWorker("set-task-progress-stale", { taskId: "task-conc-p1", progress: 30, status: "in_progress", stampId: "prog-a", readyFile: path.join(dbPath,"pa.ready"), goFile: path.join(dbPath,"p.go") }, env);
    const pB = runWorker("set-task-progress-stale", { taskId: "task-conc-p2", progress: 60, status: "in_progress", stampId: "prog-b", readyFile: path.join(dbPath,"pb.ready"), goFile: path.join(dbPath,"p.go") }, env);
    const pStart = Date.now();
    while (!(fs.existsSync(path.join(dbPath,"pa.ready")) && fs.existsSync(path.join(dbPath,"pb.ready")))) { if (Date.now()-pStart>30000) throw new Error("progress workers not ready"); await new Promise(r=>setTimeout(r,50)); }
    fs.writeFileSync(path.join(dbPath,"p.go"), "go");
    const [pa,pb] = await Promise.all([pA,pB]);
    expect(pa.code).toBe(0); expect(pb.code).toBe(0);
    expect(parseLastJson(pa.stdout).ok).toBe(true); expect(parseLastJson(pb.stdout).ok).toBe(true);

    // Concurrent expense creation (different records, same project).
    for (const f of ["ea.ready","eb.ready","e.go"]) try { fs.unlinkSync(path.join(dbPath,f)); } catch {}
    const eA = runWorker("create-expense-stale", { id: "exp-conc-a", projectId, description: "Concurrent expense A", amount: 1100, vendor: "VA", incurredDate: "2026-11-03", readyFile: path.join(dbPath,"ea.ready"), goFile: path.join(dbPath,"e.go") }, env);
    const eB = runWorker("create-expense-stale", { id: "exp-conc-b", projectId, description: "Concurrent expense B", amount: 2200, vendor: "VB", incurredDate: "2026-11-04", readyFile: path.join(dbPath,"eb.ready"), goFile: path.join(dbPath,"e.go") }, env);
    const eStart = Date.now();
    while (!(fs.existsSync(path.join(dbPath,"ea.ready")) && fs.existsSync(path.join(dbPath,"eb.ready")))) { if (Date.now()-eStart>30000) throw new Error("expense workers not ready"); await new Promise(r=>setTimeout(r,50)); }
    fs.writeFileSync(path.join(dbPath,"e.go"), "go");
    const [ea,eb] = await Promise.all([eA,eB]);
    expect(ea.code).toBe(0); expect(eb.code).toBe(0);
    expect(parseLastJson(ea.stdout).ok).toBe(true); expect(parseLastJson(eb.stdout).ok).toBe(true);

    // Concurrent payment creation (different records/payments, same project, different approved expenses).
    for (const f of ["paya.ready","payb.ready","pay.go"]) try { fs.unlinkSync(path.join(dbPath,f)); } catch {}
    const payA = runWorker("create-payment-stale", { id: "pay-conc-a", expenseId: "exp-pay-1", amount: 1000, reference: "PAY-A", readyFile: path.join(dbPath,"paya.ready"), goFile: path.join(dbPath,"pay.go") }, env);
    const payB = runWorker("create-payment-stale", { id: "pay-conc-b", expenseId: "exp-pay-2", amount: 2000, reference: "PAY-B", readyFile: path.join(dbPath,"payb.ready"), goFile: path.join(dbPath,"pay.go") }, env);
    const payStart = Date.now();
    while (!(fs.existsSync(path.join(dbPath,"paya.ready")) && fs.existsSync(path.join(dbPath,"payb.ready")))) { if (Date.now()-payStart>30000) throw new Error("payment workers not ready"); await new Promise(r=>setTimeout(r,50)); }
    fs.writeFileSync(path.join(dbPath,"pay.go"), "go");
    const [paya,payb] = await Promise.all([payA,payB]);
    expect(paya.code).toBe(0); expect(payb.code).toBe(0);
    expect(parseLastJson(paya.stdout).ok).toBe(true); expect(parseLastJson(payb.stdout).ok).toBe(true);

    // Final state must contain all concurrent records.
    const finalRead = parseLastJson((await runWorker("read", {}, env)).stdout);
    expect(finalRead.taskIds).toEqual(expect.arrayContaining(["task-conc-a","task-conc-b","task-conc-p1","task-conc-p2"]));
    expect(finalRead.expenseIds).toEqual(expect.arrayContaining(["exp-conc-a","exp-conc-b","exp-pay-1","exp-pay-2"]));
    expect(finalRead.paymentIds).toEqual(expect.arrayContaining(["pay-conc-a","pay-conc-b"]));
    expect(finalRead.revision).toBeGreaterThan(base.revision);
  }, 240000);
});



