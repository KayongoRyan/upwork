import { beforeEach, describe, expect, it, vi } from "vitest";

type Doc = Record<string, any>;

function makeCollection(shared: Map<string, Doc>) {
  return {
    find(filter: any = {}) {
      let rows = Array.from(shared.values());
      if (filter && typeof filter === "object" && filter._id && typeof filter._id === "object" && Array.isArray(filter._id.$in)) {
        const ids = new Set(filter._id.$in);
        rows = rows.filter((r) => ids.has(r._id));
      }
      const cursor = {
        sort(sortSpec: any) { if (sortSpec?._seq) rows.sort((a,b)=>(a._seq??0)-(b._seq??0)); return cursor; },
        async toArray() { return rows.map((r) => ({ ...r })); },
      };
      return cursor;
    },
    async findOne(filter: any) { const row = shared.get(filter?._id); return row ? { ...row } : null; },
    async insertOne(doc: Doc) { shared.set(doc._id, { ...doc }); return { insertedId: doc._id }; },
    async replaceOne(filter: any, replacement: Doc, opts: any = {}) {
      const exists = shared.has(filter._id);
      if (!exists && !opts.upsert) return { matchedCount: 0, modifiedCount: 0 };
      shared.set(filter._id, { ...replacement });
      return { matchedCount: exists ? 1 : 0, modifiedCount: 1 };
    },
    async updateOne(filter: any, update: Doc, opts: any = {}) {
      const exists = shared.has(filter._id);
      if (!exists && !opts.upsert) return { matchedCount: 0, modifiedCount: 0 };
      const cur = shared.get(filter._id) ?? {};
      const next = { ...cur };
      if (update.$setOnInsert && !exists) Object.assign(next, update.$setOnInsert);
      if (update.$set) Object.assign(next, update.$set);
      if (update.$inc) for (const [k,v] of Object.entries(update.$inc)) next[k] = (Number(next[k] ?? 0) + Number(v));
      shared.set(filter._id, next);
      return { matchedCount: exists ? 1 : 0, modifiedCount: 1 };
    },
    async findOneAndUpdate(filter: any, update: Doc) {
      const id = filter?._id;
      const row = shared.get(id);
      if (Object.prototype.hasOwnProperty.call(filter, "revision")) {
        if (!row || row.revision !== filter.revision) return null;
      }
      if (!row && !Object.keys(update.$setOnInsert ?? {}).length && !update.$inc) return null;
      const cur = row ?? {};
      const next = { ...cur };
      if (update.$setOnInsert && !row) Object.assign(next, update.$setOnInsert);
      if (update.$set) Object.assign(next, update.$set);
      if (update.$inc) for (const [k,v] of Object.entries(update.$inc)) next[k] = (Number(next[k] ?? 0) + Number(v));
      shared.set(id, next);
      return { ...next };
    },
    async deleteOne(filter: any) { const existed = shared.delete(filter._id); return { deletedCount: existed ? 1 : 0 }; },
    async deleteMany() { const n=shared.size; shared.clear(); return { deletedCount:n }; },
    async bulkWrite(ops: any[]) {
      for (const op of ops) {
        if (op.replaceOne) shared.set(op.replaceOne.filter._id, { ...op.replaceOne.replacement });
        else if (op.deleteOne) shared.delete(op.deleteOne.filter._id);
      }
      return { ok: 1 };
    },
    async createIndex() { return "ok"; },
  };
}

function makeDb() {
  const collections = new Map<string, Map<string, Doc>>();
  return {
    collections,
    collection(name: string) { if (!collections.has(name)) collections.set(name, new Map()); return makeCollection(collections.get(name)!); },
    async listCollections() { return { toArray: async () => Array.from(collections.keys()).map((name) => ({ name })) }; },
    async createCollection(name: string) { if (!collections.has(name)) collections.set(name, new Map()); },
    command: async () => ({ ok: 1 }),
  };
}

const dbs = { administrator: makeDb(), project_manager: makeDb(), site_engineer: makeDb(), quantity_surveyor: makeDb() };
function resetDbs() { for (const db of Object.values(dbs)) db.collections.clear(); }

function snapshotDbs() {
  const snap = new Map<string, Map<string, Map<string, Doc>>>();
  for (const [dbName, db] of Object.entries(dbs) as any) {
    const colSnap = new Map<string, Map<string, Doc>>();
    for (const [colName, col] of db.collections.entries()) colSnap.set(colName, new Map(Array.from(col.entries()).map(([k,v]: any) => [k, { ...v }])));
    snap.set(dbName, colSnap);
  }
  return snap;
}
function restoreDbs(snap: Map<string, Map<string, Map<string, Doc>>>) {
  for (const [dbName, db] of Object.entries(dbs) as any) {
    db.collections.clear();
    const colSnap = snap.get(dbName);
    if (!colSnap) continue;
    for (const [colName, col] of colSnap.entries()) db.collections.set(colName, new Map(Array.from(col.entries()).map(([k,v]: any) => [k, { ...v }])));
  }
}

let failRevisionBumpOnce = false;

const runtime = {
  client: {
    startSession: () => ({
      async withTransaction(fn: any) {
        const snap = snapshotDbs();
        try { return await fn(); } catch (e) { restoreDbs(snap); throw e; }
      },
      async endSession() {},
    }),
  },
  dbs,
};

vi.mock("@/lib/server/mongo", () => ({
  getMongoRuntime: vi.fn(async () => runtime),
  requirePersistenceInProduction: (v: any) => v,
  resetMongoRuntime: vi.fn(async () => {}),
  isMongoConnectivityError: () => false,
  isTransactionUnsupported: () => false,
  PersistenceError: class PersistenceError extends Error { constructor(cause?: unknown) { super("persistence"); (this as any).cause = cause; } },
  portalDatabaseName: (p: string) => p,
}));

const seedState = () => ({
  projects: [], users: [], employees: [], documents: [], activityLogs: [], workComments: [],
  tasks: [], calendarEvents: [], progressMarks: [], costReports: [], variations: [], expenses: [],
  payments: [], costChanges: [], reports: [], boq: [], notices: [], notifications: [],
  settings: { orgName: "X", currency: "RWF", timezone: "Africa/Kigali" },
  monthlyActivity: [],
});
vi.mock("@/lib/mock-data/seed", () => ({ createSeedState: () => seedState() }));
vi.mock("@/lib/data/reducer", () => ({
  adminReducer: (state: any, action: any) => {
    if (action.type === "noop") return state;
    if (action.type === "add-project") return { ...state, projects: [...state.projects, action.project] };
    if (action.type === "add-task-and-event") return {
      ...state,
      tasks: [...state.tasks, { id: action.taskId, projectId: action.projectId, title: action.title, status: "pending", progress: 0 }],
      calendarEvents: [...(state.calendarEvents ?? []), { id: action.eventId, title: action.title, kind: "meeting", date: "2026-11-06" }],
    };
    return state;
  },
}));

function clearStoreGlobals() {
  const g = globalThis as any;
  for (const k of ["__cpmisPortalState","__cpmisPortalReady","__cpmisPortalMemory","__cpmisPortalInit","__cpmisPortalQueue","__cpmisWorkspaceRevision"]) delete g[k];
}

function preseedDb() {
  const metaMap = dbs.administrator.collections.get("meta") ?? new Map();
  dbs.administrator.collections.set("meta", metaMap);
  metaMap.set("seed", { _id: "seed", version: 1, seededAt: new Date().toISOString() });
  metaMap.set("schema", { _id: "schema", version: 99, updatedAt: new Date().toISOString() });
  metaMap.set("workspace_revision", { _id: "workspace_revision", revision: 1, updatedAt: new Date().toISOString() });
  const settingsMap = dbs.administrator.collections.get("settings") ?? new Map();
  dbs.administrator.collections.set("settings", settingsMap);
  settingsMap.set("org", { _id: "org", orgName: "X", currency: "RWF", timezone: "Africa/Kigali" });
  const monthlyMap = dbs.administrator.collections.get("monthlyActivity") ?? new Map();
  dbs.administrator.collections.set("monthlyActivity", monthlyMap);
  monthlyMap.set("monthly", { _id: "monthly", items: [] });
  for (const name of ["projects","users","employees","documents","activityLogs","workComments","costChanges","notifications"]) if (!dbs.administrator.collections.has(name)) dbs.administrator.collections.set(name, new Map());
  for (const name of ["tasks","calendarEvents","progressMarks","costReports","variations","expenses","payments","notifications"]) if (!dbs.project_manager.collections.has(name)) dbs.project_manager.collections.set(name, new Map());
  for (const name of ["reports","notifications"]) if (!dbs.site_engineer.collections.has(name)) dbs.site_engineer.collections.set(name, new Map());
  for (const name of ["boq","notifications"]) if (!dbs.quantity_surveyor.collections.has(name)) dbs.quantity_surveyor.collections.set(name, new Map());
}

describe("transaction failure rolls back partial cross-database changes", () => {
  beforeEach(() => {
    vi.resetModules();
    resetDbs();
    clearStoreGlobals();
    preseedDb();
    failRevisionBumpOnce = false;
  });

  it("rolls back writes across portal DBs when transaction fails mid-commit", async () => {
    const store = await import("@/lib/server/portal-store");
    await store.readState();
    const revBefore = await store.readWorkspaceRevision();
    expect(revBefore).toBe(1);

    // Wrap admin meta findOneAndUpdate to fail on revision bump (after other writes in tx).
    const adminMeta = dbs.administrator.collections.get("meta")!;
    const orig = (dbs.administrator.collection("meta") as any).findOneAndUpdate.bind(dbs.administrator.collection("meta"));
    (dbs.administrator.collection("meta") as any).findOneAndUpdate = async (filter: any, update: any, opts: any) => {
      if (filter?._id === "workspace_revision" && update?.$inc?.revision === 1) {
        throw new Error("injected transaction failure");
      }
      return orig(filter, update, opts);
    };

    await expect(store.applyAction({ type: "add-task-and-event", projectId: "p1", taskId: "task-tx", eventId: "evt-tx", title: "TX" } as any)).rejects.toThrow();

    // Partial cross-database writes must be rolled back.
    const tasks = Array.from(dbs.project_manager.collections.get("tasks")?.values() ?? []);
    const events = Array.from(dbs.project_manager.collections.get("calendarEvents")?.values() ?? []);
    expect(tasks.find((t: any) => t.id === "task-tx")).toBeUndefined();
    expect(events.find((e: any) => e.id === "evt-tx")).toBeUndefined();

    // Revision must not advance.
    const revAfter = dbs.administrator.collections.get("meta")?.get("workspace_revision") as any;
    expect(revAfter.revision).toBe(1);

    // Fresh load sees no partial state.
    clearStoreGlobals();
    const store2 = await import("@/lib/server/portal-store");
    const state = await store2.readState();
    expect((state.tasks as any[]).some((t) => t.id === "task-tx")).toBe(false);
    expect(((state.calendarEvents ?? []) as any[]).some((e) => e.id === "evt-tx")).toBe(false);
  });
});
