import { afterEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import express from "express";
import client from "prom-client";
import { config } from "../../backend/src/config.js";
import { createMetrics, normalizeMethod, normalizeRoute, statusClass } from "../../backend/src/lib/metrics.js";
import { createMetricsRouter } from "../../backend/src/routes/metrics.js";

type ServerHandle = { server: http.Server; baseUrl: string };

async function listen(app: express.Express): Promise<ServerHandle> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("test server did not bind");
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
}

async function close(server: http.Server): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
}

function makeApp() {
  const metrics = createMetrics(new client.Registry());
  const app = express();
  app.use(metrics.metricsMiddleware);
  app.get("/api/v1/health", (_req, res) => res.json({ ok: true }));
  app.get("/api/v1/projects/:id", (req, res) => {
    if (req.params.id === "boom") return res.status(500).json({ ok: false, error: "boom" });
    if (req.params.id === "missing") return res.status(404).json({ ok: false, error: "not-found" });
    return res.json({ ok: true, id: req.params.id });
  });
  app.use(createMetricsRouter({ registry: metrics.registry }));
  // 404 after metrics router so unmatched requests still get observed.
  app.use((_req, res) => res.status(404).json({ ok: false, error: "not-found" }));
  return { app, registry: metrics.registry };
}

describe("Express metrics", () => {
  const originalKey = config.internalService.key;
  const originalKeyConfigured = config.internalService.keyConfigured;

  afterEach(() => {
    config.internalService.key = originalKey;
    config.internalService.keyConfigured = originalKeyConfigured;
    vi.restoreAllMocks();
  });

  it("normalizes methods, routes, and status classes to bounded labels", () => {
    expect(normalizeMethod("get")).toBe("GET");
    expect(normalizeMethod("TRACE")).toBe("OTHER");
    expect(normalizeMethod(undefined as unknown as string)).toBe("OTHER");

    expect(normalizeRoute({ baseUrl: "/api/v1", route: { path: "/projects/:id" } } as never)).toBe("/api/v1/projects/:id");
    expect(normalizeRoute({ baseUrl: "", route: { path: "/metrics" } } as never)).toBe("/metrics");
    expect(normalizeRoute({ baseUrl: "", route: undefined } as never)).toBe("unmatched");

    expect(statusClass(200)).toBe("2xx");
    expect(statusClass(404)).toBe("4xx");
    expect(statusClass(503)).toBe("5xx");
    expect(statusClass("oops")).toBe("unknown");
  });

  it("records request counts/duration and keeps labels bounded", async () => {
    config.internalService.key = "test-internal-key";
    config.internalService.keyConfigured = true;
    const { app, registry } = makeApp();
    const { server, baseUrl } = await listen(app);
    try {
      const ids = ["42", "99"];
      for (const id of ids) {
        const res = await fetch(`${baseUrl}/api/v1/projects/${id}`);
        expect(res.status).toBe(200);
        await res.json();
      }
      const missing = await fetch(`${baseUrl}/api/v1/projects/missing`);
      expect(missing.status).toBe(404);
      await missing.json();

      const boom = await fetch(`${baseUrl}/api/v1/projects/boom`);
      expect(boom.status).toBe(500);
      await boom.json();

      const unmatched = await fetch(`${baseUrl}/nope/secret-user-123?token=abc`);
      expect(unmatched.status).toBe(404);
      await unmatched.json();

      const metricsRes = await fetch(`${baseUrl}/metrics`, {
        headers: { "x-internal-service-key": "test-internal-key" },
      });
      expect(metricsRes.status).toBe(200);
      expect(metricsRes.headers.get("content-type")).toContain("text/plain");
      const body = await metricsRes.text();

      expect(body).toContain("cpmis_api_http_requests_total");
      expect(body).toContain("cpmis_api_http_request_duration_seconds");
      expect(body).toContain('method="GET",route="/api/v1/projects/:id",status_class="2xx"');
      expect(body).toContain('method="GET",route="/api/v1/projects/:id",status_class="4xx"');
      expect(body).toContain('method="GET",route="/api/v1/projects/:id",status_class="5xx"');
      expect(body).toContain('method="GET",route="unmatched",status_class="4xx"');

      // Histogram should produce count/sum/bucket samples for observed routes.
      expect(body).toMatch(/cpmis_api_http_request_duration_seconds_count\{[^}]*route="\/api\/v1\/projects\/:id"[^}]*\} [1-9]/);
      expect(body).toMatch(/cpmis_api_http_request_duration_seconds_sum\{[^}]*route="\/api\/v1\/projects\/:id"[^}]*\} [0-9.]+/);

      // Bounded-label safety: never leak raw IDs, raw unmatched path, query, or secrets.
      for (const forbidden of ["secret-user-123", "/api/v1/projects/42", "/api/v1/projects/99", "token=abc", "test-internal-key", "userId", "requestId", "jobId", "email"]) {
        expect(body).not.toContain(forbidden);
      }

      const metricsJson = await registry.getMetricsAsJSON();
      const counter = metricsJson.find((m) => m.name === "cpmis_api_http_requests_total");
      expect(counter).toBeTruthy();
      const countValues = (counter?.values ?? []) as Array<{ labels: Record<string, string>; value: number }>;
      const okCount = countValues.find((v) => v.labels.route === "/api/v1/projects/:id" && v.labels.status_class === "2xx")?.value;
      expect(okCount).toBe(2);
    } finally {
      await close(server);
    }
  });

  it("returns 503 when INTERNAL_SERVICE_KEY is absent even if a dev fallback key exists", async () => {
    // Simulates non-production fallback: key is usable for internal calls, but env var was not configured.
    config.internalService.key = "dev-internal-service-key";
    config.internalService.keyConfigured = false;

    const { app } = makeApp();
    const { server, baseUrl } = await listen(app);
    try {
      const res = await fetch(`${baseUrl}/metrics`, {
        headers: { "x-internal-service-key": "dev-internal-service-key" },
      });
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ ok: false, error: "metrics-auth-not-configured" });
    } finally {
      await close(server);
    }
  });

  it("protects /metrics when key is missing or invalid", async () => {
    config.internalService.key = "";
    config.internalService.keyConfigured = false;
    const { app } = makeApp();
    const { server, baseUrl } = await listen(app);
    try {
      const missingConfig = await fetch(`${baseUrl}/metrics`);
      expect(missingConfig.status).toBe(503);
      expect(await missingConfig.json()).toMatchObject({ ok: false, error: "metrics-auth-not-configured" });
    } finally {
      await close(server);
    }

    config.internalService.key = "real-key";
    config.internalService.keyConfigured = true;
    const { app: app2 } = makeApp();
    const { server: server2, baseUrl: baseUrl2 } = await listen(app2);
    try {
      const missingCreds = await fetch(`${baseUrl2}/metrics`);
      expect(missingCreds.status).toBe(401);
      expect(await missingCreds.json()).toMatchObject({ ok: false, error: "unauthorized" });

      const bad = await fetch(`${baseUrl2}/metrics`, { headers: { "x-internal-service-key": "wrong" } });
      expect(bad.status).toBe(401);
      expect(await bad.json()).toMatchObject({ ok: false, error: "unauthorized" });

      const badBearer = await fetch(`${baseUrl2}/metrics`, { headers: { authorization: "Bearer wrong" } });
      expect(badBearer.status).toBe(401);
      expect(await badBearer.json()).toMatchObject({ ok: false, error: "unauthorized" });

      const okHeader = await fetch(`${baseUrl2}/metrics`, { headers: { "x-internal-service-key": "real-key" } });
      expect(okHeader.status).toBe(200);
      const headerBody = await okHeader.text();
      expect(headerBody).toContain("# HELP cpmis_api_http_requests_total");

      const okBearer = await fetch(`${baseUrl2}/metrics`, { headers: { authorization: "Bearer real-key" } });
      expect(okBearer.status).toBe(200);
      const bearerBody = await okBearer.text();
      expect(bearerBody).toContain("# HELP cpmis_api_http_requests_total");
    } finally {
      await close(server2);
    }
  });
});
