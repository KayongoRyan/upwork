/* eslint-disable @typescript-eslint/no-explicit-any */
import { beforeEach, describe, expect, it, vi } from "vitest";

const hasMongo = !!process.env.MONGODB_URI;
const describeIf = hasMongo ? describe : describe.skip;

vi.mock("next/headers", () => ({ cookies: vi.fn(async () => ({ get: () => undefined, set: () => {}, delete: () => {} })) }));
vi.mock("next/navigation", () => ({ redirect: vi.fn((url: string) => { throw new Error(`redirect:${url}`); }) }));
vi.mock("next/server", () => ({ NextResponse: class { cookies = { set: () => {} }; static json() { return new Response(); } } }));

function resetGlobals() {
  const g = globalThis as any;
  for (const k of ["__cpmisMongoRuntime","__cpmisMongoConnecting","__cpmisMongoRetryAt","__cpmisMongoWarned","__cpmisPortalState","__cpmisPortalReady","__cpmisPortalMemory","__cpmisPortalInit","__cpmisPortalQueue","__cpmisWorkspaceRevision"]) delete g[k];
}

describeIf("MongoDB replica-set transaction environment", () => {
  beforeEach(() => { vi.resetModules(); resetGlobals(); });

  it("supports transactions for workspace writes", async () => {
    const store = await import("@/lib/server/portal-store");
    const state = await store.readState();
    const rev0 = await store.readWorkspaceRevision();
    expect(typeof rev0).toBe("number");

    const next = await store.applyAction({ type: "add-calendar-event", input: { projectId: state.projects[0]?.id ?? "proj-1", title: "RS test", date: "2026-11-06", kind: "meeting" } } as any);
    expect(next.calendarEvents.some((e: any) => e.title === "RS test")).toBe(true);
    expect(await store.readWorkspaceRevision()).toBeGreaterThan(rev0);

    // cleanup close
    const g = globalThis as any;
    await g.__cpmisMongoRuntime?.client?.close?.().catch(() => {});
    resetGlobals();
  });
});
