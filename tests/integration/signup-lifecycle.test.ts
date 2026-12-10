/* eslint-disable @typescript-eslint/no-explicit-any */
import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({ get: () => undefined, set: () => {}, delete: () => {} })),
}));
vi.mock("next/navigation", () => ({
  redirect: vi.fn((url: string) => { throw new Error(`redirect:${url}`); }),
}));
vi.mock("next/server", () => ({
  NextResponse: class { cookies = { set: () => {} }; static json() { return new Response(); } },
}));

function resetGlobals() {
  const g = globalThis as any;
  delete g.__cpmisMongoRuntime;
  delete g.__cpmisMongoConnecting;
  delete g.__cpmisMongoRetryAt;
  delete g.__cpmisMongoWarned;
  delete g.__cpmisPortalState;
  delete g.__cpmisPortalReady;
  delete g.__cpmisPortalMemory;
  delete g.__cpmisPortalInit;
  delete g.__cpmisPortalQueue;
  delete g.__cpmisAuth;
  delete g.__cpmisOtp;
  delete g.__cpmisPasswordReset;
}

async function closeRuntimeFromGlobal() {
  const g = globalThis as any;
  try { await g.__cpmisMongoRuntime?.client?.close?.(); } catch {}
}

async function loadApp() {
  vi.resetModules();
  resetGlobals();
  const { requestContext } = await import("../../backend/src/middleware/requestContext.js");
  const { cpmisRouter } = await import("../../backend/src/routes/cpmis.js");
  const { cpmisRemainingRouter } = await import("../../backend/src/routes/cpmis-remaining.js");
  const { businessRouter } = await import("../../backend/src/routes/business.js");
  const portalStore = await import("../../lib/server/portal-store");

  const app = express();
  app.use(express.json());
  app.use(requestContext);
  app.use("/api/v1/cpmis", cpmisRouter);
  app.use("/api/v1/cpmis", cpmisRemainingRouter);
  app.use("/api/v1/cpmis/business", businessRouter);
  return { app, portalStore };
}

const PORTALS = [
  { portal: "administrator", cookie: "cpmis_session_admin", redirectTo: "/admin" },
  { portal: "project_manager", cookie: "cpmis_session_pm", redirectTo: "/pm" },
  { portal: "site_engineer", cookie: "cpmis_session_se", redirectTo: "/se" },
  { portal: "quantity_surveyor", cookie: "cpmis_session_qs", redirectTo: "/qs" },
] as const;

beforeEach(async () => {
  await closeRuntimeFromGlobal();
  resetGlobals();
  vi.resetModules();
  process.env.MONGODB_URI = "mongodb://127.0.0.1:1";
  (process.env as any).NODE_ENV = "test";
  process.env.MONGODB_DB_ADMIN = "test_vertexa_admin";
  process.env.MONGODB_DB_PM = "test_vertexa_pm";
  process.env.MONGODB_DB_SE = "test_vertexa_se";
  process.env.MONGODB_DB_QS = "test_vertexa_qs";
  process.env.OTP_DEMO_FALLBACK = "true";
  process.env.OTP_EMAIL_PROVIDER = "demo";
  delete process.env.SMTP_HOST;
  delete process.env.SMTP_PORT;
  delete process.env.SMTP_USER;
  delete process.env.SMTP_PASS;
  delete process.env.SMTP_FROM;
  delete process.env.SMTP_FROM_NAME;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_ANON_KEY;
  delete process.env.SUPABASE_PUBLISHABLE_KEY;
}, 180000);

describe("signup lifecycle (all portals)", () => {
  it("completes request-otp -> verify-otp -> session -> dashboard state for every portal", async () => {
    const { app, portalStore } = await loadApp();

    for (const [index, cfg] of PORTALS.entries()) {
      const agent = request.agent(app);
      const email = `signup.${cfg.portal}.${index}@example.com`;
      const phone = `+25070000${1000 + index}`;

      const requestOtp = await agent
        .post("/api/v1/cpmis/auth/signup/request-otp")
        .set("Origin", "http://localhost:3030")
        .set("Host", "localhost:3030")
        .send({
          portal: cfg.portal,
          firstName: "Test",
          lastName: cfg.portal,
          phone,
          email,
          password: "Password123!",
        });

      expect(requestOtp.status, `${cfg.portal} request-otp`).toBe(200);
      expect(requestOtp.body.ok).toBe(true);
      expect(requestOtp.body.challengeId).toBeTruthy();
      expect(["demo", "email"]).toContain(requestOtp.body.delivery);
      expect(requestOtp.body.demoOtp).toMatch(/^\d{6}$/);

      const verify = await agent
        .post("/api/v1/cpmis/auth/signup/verify-otp")
        .set("Origin", "http://localhost:3030")
        .set("Host", "localhost:3030")
        .send({
          portal: cfg.portal,
          challengeId: requestOtp.body.challengeId,
          otp: requestOtp.body.demoOtp,
        });

      expect(verify.status, `${cfg.portal} verify-otp`).toBe(200);
      expect(verify.body.ok).toBe(true);
      expect(verify.body.redirectTo).toBe(cfg.redirectTo);
      const setCookie = ([] as string[]).concat(verify.headers["set-cookie"] ?? []).join("; ");
      expect(setCookie).toContain(`${cfg.cookie}=`);

      const session = await agent
        .get(`/api/v1/cpmis/auth/session/${cfg.portal}`)
        .set("Origin", "http://localhost:3030")
        .set("Host", "localhost:3030");
      expect(session.status, `${cfg.portal} session`).toBe(200);
      expect(session.body.ok).toBe(true);
      expect(session.body.user.email.toLowerCase()).toBe(email);
      expect(session.body.user.role).toBe(cfg.portal);

      const state = await agent
        .get(`/api/v1/cpmis/portal/${cfg.portal}/state`)
        .set("Origin", "http://localhost:3030")
        .set("Host", "localhost:3030");
      expect(state.status, `${cfg.portal} state`).toBe(200);
      expect(state.body).toBeTruthy();

      const signOut = await agent
        .post("/api/v1/cpmis/auth/sign-out")
        .set("Origin", "http://localhost:3030")
        .set("Host", "localhost:3030")
        .send({ portal: cfg.portal, csrfToken: session.body.user.csrfToken });
      expect(signOut.status, `${cfg.portal} sign-out`).toBe(200);
      expect(signOut.body.ok).toBe(true);
    }

    const finalState = await portalStore.readState();
    for (const cfg of PORTALS) {
      const email = `signup.${cfg.portal}.${PORTALS.indexOf(cfg)}@example.com`;
      const found = finalState.users.find((u: any) => u.email?.toLowerCase() === email);
      expect(found, `${cfg.portal} user persisted`).toBeTruthy();
      expect(found?.role).toBe(cfg.portal);
    }
  }, 180000);
});

