import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

vi.mock("../../backend/src/db.js", () => ({
  ensureDb: vi.fn(),
  mongoStartupHelp: "safe startup help without credentials",
}));

import { healthRouter } from "../../backend/src/routes/health.js";
import { requestContext } from "../../backend/src/middleware/requestContext.js";
import { logger } from "../../backend/src/lib/logger";
import { config } from "../../backend/src/config.js";
import { ensureDb } from "../../backend/src/db.js";

function requestIdApp() {
  const app = express();
  app.use(requestContext);
  app.get("/ping", (req, res) => {
    res.json({ requestId: req.requestId });
  });
  return app;
}

function healthApp() {
  const app = express();
  app.use(requestContext);
  app.use("/health", healthRouter);
  return app;
}

async function flushLogs() {
  await new Promise((resolve) => setImmediate(resolve));
}

describe("Express request correlation", () => {
  let infoSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {});
  });

  afterEach(() => {
    infoSpy.mockRestore();
  });

  it("echoes a safe incoming request id and uses it in the access log", async () => {
    const res = await request(requestIdApp())
      .get("/ping?token=super-secret&email=a%40b.com")
      .set("x-request-id", "req-123.abc:XYZ");

    expect(res.status).toBe(200);
    expect(res.headers["x-request-id"]).toBe("req-123.abc:XYZ");
    expect(res.body.requestId).toBe("req-123.abc:XYZ");

    await flushLogs();
    const entry = (infoSpy.mock.calls as unknown[][]).find((call) => call[0] === "http.request")?.[1] as Record<string, unknown>;
    expect(entry).toBeDefined();
    expect(entry.requestId).toBe("req-123.abc:XYZ");
    expect(entry.path).toBe("/ping");
    expect(JSON.stringify(entry)).not.toContain("super-secret");
    expect(JSON.stringify(entry)).not.toContain("a%40b.com");
  });

  it("generates a UUID when an unsafe request id is supplied", async () => {
    const res = await request(requestIdApp()).get("/ping").set("x-request-id", "bad value with spaces");

    expect(res.status).toBe(200);
    expect(res.headers["x-request-id"]).not.toBe("bad value with spaces");
    expect(res.headers["x-request-id"]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    expect(res.body.requestId).toBe(res.headers["x-request-id"]);
  });

  it("generates a UUID when the request id is too long", async () => {
    const res = await request(requestIdApp()).get("/ping").set("x-request-id", "x".repeat(129));

    expect(res.headers["x-request-id"]).not.toBe("x".repeat(129));
    expect(res.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/i);
  });

  it("generates a request id when none is supplied", async () => {
    const res = await request(requestIdApp()).get("/ping");

    expect(res.headers["x-request-id"]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    expect(res.body.requestId).toBe(res.headers["x-request-id"]);
  });
});

describe("Express health endpoints", () => {
  const ensureDbMock = vi.mocked(ensureDb);
  const originalIsProduction = config.isProduction;

  afterEach(() => {
    config.isProduction = originalIsProduction;
    ensureDbMock.mockReset();
  });

  it("serves liveness without touching MongoDB or leaking infrastructure details", async () => {
    const res = await request(healthApp()).get("/health");

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, service: "vertexa-cpmis-api", status: "alive" });
    expect(res.body.requestId).toBe(res.headers["x-request-id"]);
    expect(ensureDbMock).not.toHaveBeenCalled();
    expect(JSON.stringify(res.body).toLowerCase()).not.toContain("mongodb://");
    expect(JSON.stringify(res.body)).not.toContain(config.mongoUri);
    expect(res.body.dependencies).toBeUndefined();
  });

  it("reports readiness when MongoDB ping succeeds", async () => {
    ensureDbMock.mockResolvedValue({ command: vi.fn().mockResolvedValue({ ok: 1 }) } as never);

    const res = await request(healthApp()).get("/health/ready");

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      ok: true,
      status: "ready",
      dependencies: { mongodb: "connected" },
    });
    expect(res.body.requestId).toBe(res.headers["x-request-id"]);
    expect(JSON.stringify(res.body)).not.toContain(config.mongoUri);
  });

  it("returns 503 with safe diagnostics when MongoDB is unavailable", async () => {
    ensureDbMock.mockRejectedValue(new Error(`connect failed for ${config.mongoUri}`));

    const res = await request(healthApp()).get("/health/ready");

    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({
      ok: false,
      error: "mongodb_unavailable",
      status: "not-ready",
      dependencies: { mongodb: "disconnected" },
    });
    const dumped = JSON.stringify(res.body);
    expect(dumped).not.toContain(config.mongoUri);
    expect(dumped.toLowerCase()).not.toContain("mongodb://");
    expect(dumped).not.toContain("connect failed");
    expect(res.body.help).toBeTruthy();
  });

  it("omits developer help from readiness responses in production", async () => {
    config.isProduction = true;
    ensureDbMock.mockRejectedValue(new Error("unavailable"));

    const res = await request(healthApp()).get("/health/ready");

    expect(res.status).toBe(503);
    expect(res.body.help).toBeUndefined();
    expect(res.body.dependencies).toEqual({ mongodb: "disconnected" });
  });
});
