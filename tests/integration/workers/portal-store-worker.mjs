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
      console.log(JSON.stringify({ ok: true, revision, projectIds: state.projects.map((p) => p.id), taskIds: state.tasks.map((t)=>t.id), calendarEventIds: (state.calendarEvents??[]).map((e)=>e.id), expenseIds: (state.expenses??[]).map((e)=>e.id), paymentIds: (state.payments??[]).map((p)=>p.id) }));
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

    if (cmd === "set-task-progress") {
      const state = await store.readState();
      const task = state.tasks.find((t) => t.id === payload.taskId);
      if (!task) throw new Error(`task not found: ${payload.taskId}`);
      const engineer = state.users.find((u) => u.role === "site_engineer" && u.status === "active" && `${u.firstName} ${u.lastName}` === task.assignee && u.projectId === task.projectId)
        ?? state.users.find((u) => u.role === "site_engineer" && u.status === "active" && u.projectId === task.projectId);
      const result = await store.applyAction({ type: "set-task-progress", id: task.id, engineerId: engineer?.id ?? "", progress: payload.progress, status: payload.status ?? "in_progress", stamp: { id: payload.stampId, at: new Date().toISOString(), notificationId: `ntf-${payload.stampId}` } });
      const revision = await store.readWorkspaceRevision();
      const updated = result.tasks.find((t) => t.id === task.id);
      console.log(JSON.stringify({ ok: true, revision, taskId: task.id, progress: updated?.progress, status: updated?.status }));
      return;
    }

    if (cmd === "create-expense") {
      const state = await store.readState();
      const project = state.projects.find((p) => p.id === payload.projectId) ?? state.projects[0];
      const result = await store.applyAction({
        type: "create-expense",
        input: { projectId: project.id, category: payload.category ?? "material", description: payload.description ?? `Expense ${payload.id}`, amount: payload.amount ?? 1000, currency: payload.currency ?? state.settings.currency ?? "RWF", vendor: payload.vendor ?? "Vendor", incurredDate: payload.incurredDate ?? "2026-11-06" },
        stamp: { id: payload.id, at: new Date().toISOString(), actorId: payload.actorId ?? "admin-1", actorName: "Admin", actorRole: "administrator", notificationId: `ntf-${payload.id}` },
      });
      const revision = await store.readWorkspaceRevision();
      console.log(JSON.stringify({ ok: true, revision, expenseIds: (result.expenses ?? []).map((e) => e.id), projectId: project.id }));
      return;
    }

    if (cmd === "submit-expense") {
      const result = await store.applyAction({ type: "submit-expense", id: payload.expenseId, stamp: { id: payload.stampId, at: new Date().toISOString(), actorId: payload.actorId ?? "admin-1", actorName: "Admin", actorRole: "administrator", notificationId: `ntf-${payload.stampId}` } });
      const revision = await store.readWorkspaceRevision();
      const exp = (result.expenses ?? []).find((e) => e.id === payload.expenseId);
      console.log(JSON.stringify({ ok: true, revision, expenseId: payload.expenseId, status: exp?.status }));
      return;
    }

    if (cmd === "decide-expense") {
      const result = await store.applyAction({ type: "decide-expense", id: payload.expenseId, decision: payload.decision ?? "approved", note: payload.note ?? "ok", stamp: { id: payload.stampId, at: new Date().toISOString(), actorId: payload.actorId ?? "admin-1", actorName: "Admin", actorRole: "administrator", notificationId: `ntf-${payload.stampId}` } });
      const revision = await store.readWorkspaceRevision();
      const exp = (result.expenses ?? []).find((e) => e.id === payload.expenseId);
      console.log(JSON.stringify({ ok: true, revision, expenseId: payload.expenseId, status: exp?.status }));
      return;
    }

    if (cmd === "create-payment") {
      const state = await store.readState();
      const expense = (state.expenses ?? []).find((e) => e.id === payload.expenseId);
      if (!expense) throw new Error(`expense not found: ${payload.expenseId}`);
      const result = await store.applyAction({
        type: "create-payment",
        input: { projectId: expense.projectId, expenseId: expense.id, amount: payload.amount ?? expense.amount, currency: payload.currency ?? expense.currency, method: payload.method ?? "bank_transfer", reference: payload.reference ?? `ref-${payload.id}`, scheduledFor: payload.scheduledFor ?? null },
        stamp: { id: payload.id, at: new Date().toISOString(), actorId: payload.actorId ?? "admin-1", actorName: "Admin", actorRole: "administrator", notificationId: `ntf-${payload.id}` },
      });
      const revision = await store.readWorkspaceRevision();
      console.log(JSON.stringify({ ok: true, revision, paymentIds: (result.payments ?? []).map((p) => p.id) }));
      return;
    }

    async function waitForGo() {
      if (payload.readyFile) fs.writeFileSync(payload.readyFile, "ready");
      const start = Date.now();
      while (payload.goFile && !fs.existsSync(payload.goFile)) {
        if (Date.now() - start > 15000) throw new Error("timeout waiting for go file");
        await new Promise((r) => setTimeout(r, 50));
      }
    }

    if (cmd === "set-task-progress-stale") {
      await store.readState();
      const staleRevision = globalThis.__cpmisWorkspaceRevision;
      await waitForGo();
      const state = globalThis.__cpmisPortalState;
      const task = state.tasks.find((t) => t.id === payload.taskId);
      if (!task) throw new Error(`task not found: ${payload.taskId}`);
      const engineer = state.users.find((u) => u.role === "site_engineer" && u.status === "active" && `${u.firstName} ${u.lastName}` === task.assignee && u.projectId === task.projectId)
        ?? state.users.find((u) => u.role === "site_engineer" && u.status === "active" && u.projectId === task.projectId);
      const result = await store.applyAction({ type: "set-task-progress", id: task.id, engineerId: engineer?.id ?? "", progress: payload.progress, status: payload.status ?? "in_progress", stamp: { id: payload.stampId, at: new Date().toISOString(), notificationId: `ntf-${payload.stampId}` } });
      const revision = await store.readWorkspaceRevision();
      const updated = result.tasks.find((t) => t.id === task.id);
      console.log(JSON.stringify({ ok: true, staleRevision, revision, taskId: task.id, progress: updated?.progress }));
      return;
    }

    if (cmd === "create-expense-stale") {
      await store.readState();
      const staleRevision = globalThis.__cpmisWorkspaceRevision;
      await waitForGo();
      const state = globalThis.__cpmisPortalState;
      const project = state.projects.find((p) => p.id === payload.projectId) ?? state.projects[0];
      const result = await store.applyAction({ type: "create-expense", input: { projectId: project.id, category: payload.category ?? "material", description: payload.description ?? `Expense ${payload.id}`, amount: payload.amount ?? 1000, currency: payload.currency ?? state.settings.currency ?? "RWF", vendor: payload.vendor ?? "Vendor", incurredDate: payload.incurredDate ?? "2026-11-06" }, stamp: { id: payload.id, at: new Date().toISOString(), actorId: payload.actorId ?? "admin-1", actorName: "Admin", actorRole: "administrator", notificationId: `ntf-${payload.id}` } });
      const revision = await store.readWorkspaceRevision();
      console.log(JSON.stringify({ ok: true, staleRevision, revision, expenseIds: (result.expenses ?? []).map((e) => e.id) }));
      return;
    }

    if (cmd === "create-payment-stale") {
      await store.readState();
      const staleRevision = globalThis.__cpmisWorkspaceRevision;
      await waitForGo();
      const state = globalThis.__cpmisPortalState;
      const expense = (state.expenses ?? []).find((e) => e.id === payload.expenseId);
      if (!expense) throw new Error(`expense not found: ${payload.expenseId}`);
      const result = await store.applyAction({ type: "create-payment", input: { projectId: expense.projectId, expenseId: expense.id, amount: payload.amount ?? 100, currency: payload.currency ?? expense.currency, method: payload.method ?? "bank_transfer", reference: payload.reference ?? `ref-${payload.id}`, scheduledFor: payload.scheduledFor ?? null }, stamp: { id: payload.id, at: new Date().toISOString(), actorId: payload.actorId ?? "admin-1", actorName: "Admin", actorRole: "administrator", notificationId: `ntf-${payload.id}` } });
      const revision = await store.readWorkspaceRevision();
      console.log(JSON.stringify({ ok: true, staleRevision, revision, paymentIds: (result.payments ?? []).map((p) => p.id) }));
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


