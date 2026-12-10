/* eslint-disable */
import process from "node:process";

const cmd = process.argv[2];
const payload = process.argv[3] ? JSON.parse(process.argv[3]) : {};

function resetGlobals() {
  const g = globalThis;
  for (const k of ["__cpmisPortalState","__cpmisPortalReady","__cpmisPortalMemory","__cpmisPortalInit","__cpmisPortalQueue","__cpmisWorkspaceRevision","__cpmisMongoRuntime","__cpmisMongoConnecting","__cpmisMongoRetryAt","__cpmisMongoWarned"]) delete g[k];
}

async function main() {
  resetGlobals();
  const store = await import("../../../lib/server/portal-store.ts");
  try {
    if (cmd === "read") {
      const state = await store.readState();
      const revision = await store.readWorkspaceRevision();
      console.log(JSON.stringify({ ok: true, revision, projectIds: state.projects.map((p) => p.id) }));
      return;
    }
    if (cmd === "add-project") {
      const result = await store.applyAction({ type: "add-project", project: { id: payload.id, name: payload.name } });
      const revision = await store.readWorkspaceRevision();
      console.log(JSON.stringify({ ok: true, revision, projectIds: result.projects.map((p) => p.id) }));
      return;
    }
    if (cmd === "add-project-stale") {
      // Simulate an independent instance that loaded state before another committed:
      // load/cache state+revision, wait for signal file, then attempt write.
      await store.readState();
      const staleRevision = globalThis.__cpmisWorkspaceRevision;
      const staleProjectIds = (globalThis.__cpmisPortalState?.projects ?? []).map((p) => p.id);
      // signal ready
      const fs = await import("node:fs");
      if (payload.readyFile) fs.writeFileSync(payload.readyFile, "ready");
      // wait for go file
      const start = Date.now();
      while (payload.goFile && !fs.existsSync(payload.goFile)) {
        if (Date.now() - start > 15000) throw new Error("timeout waiting for go file");
        await new Promise((r) => setTimeout(r, 50));
      }
      // Keep stale in-memory state/revision (do NOT clear globals) so this process is a stale instance.
      const result = await store.applyAction({ type: "add-project", project: { id: payload.id, name: payload.name } });
      const revision = await store.readWorkspaceRevision();
      console.log(JSON.stringify({ ok: true, staleRevision, staleProjectIds, revision, projectIds: result.projects.map((p) => p.id) }));
      return;
    }
    throw new Error(`unknown cmd: ${cmd}`);
  } finally {
    const g = globalThis;
    await g.__cpmisMongoRuntime?.client?.close?.().catch(() => {});
  }
}

main().catch((err) => {
  console.error(err);
  console.log(JSON.stringify({ ok: false, error: err?.message ?? String(err), name: err?.name }));
  process.exit(1);
});
