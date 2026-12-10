/* eslint-disable */
import process from "node:process";
import fs from "node:fs";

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
      console.log(JSON.stringify({ ok: true, revision, projectIds: state.projects.map((p) => p.id), taskIds: state.tasks.map((t)=>t.id), calendarEventIds: (state.calendarEvents??[]).map((e)=>e.id) }));
      return;
    }

    if (cmd === "add-project") {
      const result = await store.applyAction({ type: "add-project", project: { id: payload.id, name: payload.name } });
      const revision = await store.readWorkspaceRevision();
      console.log(JSON.stringify({ ok: true, revision, projectIds: result.projects.map((p) => p.id) }));
      return;
    }

    if (cmd === "add-calendar-event") {
      // targets global calendar records (different collection) - used for simultaneous mixed-record writes
      const result = await store.applyAction({ type: "add-calendar-event", title: payload.title, kind: payload.kind ?? "meeting", date: payload.date ?? "2026-11-06", stamp: { id: payload.id, at: new Date().toISOString(), notificationId: `ntf-${payload.id}` } });
      const revision = await store.readWorkspaceRevision();
      console.log(JSON.stringify({ ok: true, revision, calendarEventIds: (result.calendarEvents ?? []).map((e) => e.id) }));
      return;
    }

    if (cmd === "create-task") {
      const state = await store.readState();
      const project = state.projects.find((p) => p.id === payload.projectId) ?? state.projects[0];
      const assignee = state.users.find((u) => u.role === "site_engineer" && u.projectId === project?.id)?.id
        ?? state.users.find((u) => u.role === "site_engineer")?.id
        ?? "";
      const result = await store.applyAction({
        type: "create-task",
        input: {
          projectId: project.id,
          title: payload.title ?? `Task ${payload.id}`,
          assignee,
          status: "pending",
          priority: "medium",
          dueDate: "2026-11-10",
          progress: 0,
        },
        stamp: { id: payload.id, at: new Date().toISOString(), actorId: project.managerId ?? state.users.find((u)=>u.role==="project_manager")?.id ?? "pm", notificationId: `ntf-${payload.id}` },
      });
      const revision = await store.readWorkspaceRevision();
      console.log(JSON.stringify({ ok: true, revision, taskIds: result.tasks.map((t) => t.id), projectId: project.id }));
      return;
    }

    if (cmd === "add-project-stale") {
      await store.readState();
      const staleRevision = globalThis.__cpmisWorkspaceRevision;
      const staleProjectIds = (globalThis.__cpmisPortalState?.projects ?? []).map((p) => p.id);
      if (payload.readyFile) fs.writeFileSync(payload.readyFile, "ready");
      const start = Date.now();
      while (payload.goFile && !fs.existsSync(payload.goFile)) {
        if (Date.now() - start > 15000) throw new Error("timeout waiting for go file");
        await new Promise((r) => setTimeout(r, 50));
      }
      const result = await store.applyAction({ type: "add-project", project: { id: payload.id, name: payload.name } });
      const revision = await store.readWorkspaceRevision();
      console.log(JSON.stringify({ ok: true, staleRevision, staleProjectIds, revision, projectIds: result.projects.map((p) => p.id) }));
      return;
    }

    if (cmd === "create-task-stale") {
      await store.readState();
      const staleRevision = globalThis.__cpmisWorkspaceRevision;
      if (payload.readyFile) fs.writeFileSync(payload.readyFile, "ready");
      const start = Date.now();
      while (payload.goFile && !fs.existsSync(payload.goFile)) {
        if (Date.now() - start > 15000) throw new Error("timeout waiting for go file");
        await new Promise((r) => setTimeout(r, 50));
      }
      // keep stale cache
      const state = globalThis.__cpmisPortalState;
      const project = state.projects.find((p) => p.id === payload.projectId) ?? state.projects[0];
      const assignee = state.users.find((u) => u.role === "site_engineer" && u.projectId === project?.id)?.id
        ?? state.users.find((u) => u.role === "site_engineer")?.id ?? "";
      const result = await store.applyAction({
        type: "create-task",
        input: { projectId: project.id, title: payload.title ?? `Task ${payload.id}`, assignee, status: "pending", priority: "medium", dueDate: "2026-11-10", progress: 0 },
        stamp: { id: payload.id, at: new Date().toISOString(), actorId: project.managerId ?? state.users.find((u)=>u.role==="project_manager")?.id ?? "pm", notificationId: `ntf-${payload.id}` },
      });
      const revision = await store.readWorkspaceRevision();
      console.log(JSON.stringify({ ok: true, staleRevision, revision, taskIds: result.tasks.map((t) => t.id), projectId: project.id }));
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
  console.log(JSON.stringify({ ok: false, error: err?.message ?? String(err), name: err?.name, stack: err?.stack }));
  process.exit(1);
});
