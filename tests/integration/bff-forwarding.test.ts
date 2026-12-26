/* eslint-disable @typescript-eslint/no-explicit-any */
import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { assertProductionHttpsApiUrl, resolveServerApiUrl } from "../../lib/server/api-url";

async function withUpstream(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: Buffer) => void | Promise<void>,
  fn: (baseUrl: string) => Promise<void>,
) {
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    await handler(req, res, Buffer.concat(chunks));
    if (!res.writableEnded) res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as any;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function loadBff(baseUrl: string) {
  vi.resetModules();
  process.env.CPMIS_API_URL = baseUrl;
  (process.env as any).NODE_ENV = "test";
  return await import("../../lib/server/cpmis-api");
}

afterEach(() => {
  delete process.env.CPMIS_API_URL;
  delete process.env.VERTEXA_API_URL;
  vi.resetModules();
});

describe("BFF forwarding", () => {
  it("proxyCpmisJson forwards method, path, body, headers, and set-cookie", async () => {
    let seen: any = null;
    await withUpstream((req, res, body) => {
      seen = { method: req.method, url: req.url, headers: req.headers, body: body.toString("utf8") };
      res.statusCode = 201;
      res.setHeader("content-type", "application/json");
      res.setHeader("set-cookie", "cpmis_session_pm=newtoken; Path=/; HttpOnly");
      res.end(JSON.stringify({ ok: true, id: "t1" }));
    }, async (baseUrl) => {
      const { proxyCpmisJson, CPMIS_API_PREFIX } = await loadBff(baseUrl);
      const req = new Request("https://app.example.com/api/cpmis/business/tasks?x=1", {
        method: "POST",
        headers: {
          cookie: "cpmis_session_pm=abc",
          "x-csrf-token": "csrf-1",
          "x-forwarded-for": "203.0.113.9",
          "x-forwarded-host": "app.example.com",
          "x-forwarded-proto": "https",
          origin: "https://app.example.com",
          "content-type": "application/json",
        },
        body: JSON.stringify({ title: "Task" }),
      });
      const res = await proxyCpmisJson(req, `${CPMIS_API_PREFIX}/business/tasks?x=1`);
      expect(res.status).toBe(201);
      expect(res.headers.get("set-cookie")).toContain("cpmis_session_pm=newtoken");
      expect(await res.json()).toEqual({ ok: true, id: "t1" });
      expect(seen.method).toBe("POST");
      expect(seen.url).toBe("/api/v1/cpmis/business/tasks?x=1");
      expect(seen.headers.cookie).toBe("cpmis_session_pm=abc");
      expect(seen.headers["x-csrf-token"]).toBe("csrf-1");
      expect(seen.headers["x-forwarded-for"]).toBe("203.0.113.9");
      expect(seen.headers["x-forwarded-host"]).toBe("app.example.com");
      expect(seen.headers["x-forwarded-proto"]).toBe("https");
      expect(seen.headers.origin).toBe("https://app.example.com");
      expect(seen.headers["x-api-version"]).toBe("v1");
      expect(JSON.parse(seen.body)).toEqual({ title: "Task" });
    });
  });

  it("proxyCpmisJson returns 503 when upstream is unavailable", async () => {
    const { proxyCpmisJson } = await loadBff("http://127.0.0.1:1");
    const req = new Request("https://app.example.com/api/cpmis/auth/sign-in", { method: "POST", body: "{}" });
    const res = await proxyCpmisJson(req, "/api/v1/cpmis/auth/sign-in");
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ ok: false, error: "service-unavailable" });
  });

  it("proxyCpmisRaw forwards raw body, preserves redirect and response headers", async () => {
    let seen: any = null;
    await withUpstream((req, res, body) => {
      seen = { method: req.method, url: req.url, headers: req.headers, bodyLen: body.length };
      res.statusCode = 303;
      res.setHeader("location", "/admin/users?ok=1");
      res.setHeader("set-cookie", "cpmis_session_admin=s; Path=/; HttpOnly");
      res.end();
    }, async (baseUrl) => {
      const { proxyCpmisRaw } = await loadBff(baseUrl);
      const body = new FormData();
      body.set("name", "Alice");
      const req = new Request("https://app.example.com/api/users", {
        method: "POST",
        headers: {
          cookie: "cpmis_session_admin=a",
          "x-forwarded-host": "app.example.com",
          "x-forwarded-proto": "https",
          origin: "https://app.example.com",
        },
        body,
      });
      const res = await proxyCpmisRaw(req, "/api/v1/cpmis/users");
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toBe("/admin/users?ok=1");
      expect(res.headers.get("set-cookie")).toContain("cpmis_session_admin=s");
      expect(seen.method).toBe("POST");
      expect(seen.url).toBe("/api/v1/cpmis/users");
      expect(seen.headers.cookie).toBe("cpmis_session_admin=a");
      expect(seen.headers["x-forwarded-host"]).toBe("app.example.com");
      expect(seen.bodyLen).toBeGreaterThan(0);
    });
  });

  it("proxyCpmisRaw streams multipart file bytes with auth cookies and CSRF", async () => {
    let seen: any = null;
    await withUpstream((req, res, body) => {
      seen = { method: req.method, url: req.url, headers: req.headers, body };
      res.statusCode = 303;
      res.setHeader("location", "/admin/documents?ok=1");
      res.setHeader("set-cookie", "cpmis_session_admin=rotated; Path=/; HttpOnly; Secure; SameSite=Lax");
      res.end();
    }, async (baseUrl) => {
      const { proxyCpmisRaw } = await loadBff(baseUrl);
      const fileBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
      const fd = new FormData();
      fd.set("projectId", "p1");
      fd.set("file", new Blob([fileBytes], { type: "application/pdf" }), "plan.pdf");
      const req = new Request("https://app.example.com/api/documents", {
        method: "POST",
        headers: {
          cookie: "cpmis_session_admin=abc",
          "x-csrf-token": "csrf-upload",
          "x-forwarded-host": "app.example.com",
          "x-forwarded-proto": "https",
          origin: "https://app.example.com",
        },
        body: fd,
      });
      const res = await proxyCpmisRaw(req, "/api/v1/cpmis/documents");
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toBe("/admin/documents?ok=1");
      expect(res.headers.get("set-cookie")).toContain("Secure");
      expect(seen.method).toBe("POST");
      expect(seen.url).toBe("/api/v1/cpmis/documents");
      expect(seen.headers.cookie).toBe("cpmis_session_admin=abc");
      expect(seen.headers["x-csrf-token"]).toBe("csrf-upload");
      expect(seen.headers["content-type"]).toContain("multipart/form-data; boundary=");
      expect(seen.body.toString("latin1")).toContain("plan.pdf");
      expect(seen.body.includes(Buffer.from([0x89, 0x50, 0x4e, 0x47]))).toBe(true);
    });
  });
});

describe("production API URL configuration", () => {
  it("requires an explicit HTTPS API URL in production", () => {
    expect(() => resolveServerApiUrl({ NODE_ENV: "production" })).toThrow(/must be configured/);
    expect(() => resolveServerApiUrl({ NODE_ENV: "production", CPMIS_API_URL: "http://api.example.com" })).toThrow(/https:\/\//);
    expect(resolveServerApiUrl({ NODE_ENV: "production", VERTEXA_API_URL: "https://api.example.com/" })).toBe("https://api.example.com");
  });

  it("allows private-network HTTP only with an explicit opt-in", () => {
    expect(resolveServerApiUrl({ NODE_ENV: "production", CPMIS_API_URL: "http://api:4000", CPMIS_ALLOW_INSECURE_API_URL: "true" })).toBe("http://api:4000");
    expect(() => assertProductionHttpsApiUrl("http://api.example.com", { NODE_ENV: "production" })).toThrow(/https:\/\//);
  });

  it("keeps the development default outside production", () => {
    expect(resolveServerApiUrl({ NODE_ENV: "development" })).toBe("http://localhost:4000");
  });
});
