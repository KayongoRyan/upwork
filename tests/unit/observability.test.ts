import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { logger, redactValue, sanitizeMongoUri, sanitizeUrl } from "../../backend/src/lib/logger";
import { normalizeRequestId, sanitizeRequestPath } from "../../backend/src/middleware/requestContext.js";

describe("observability redaction", () => {
  it("sanitizes MongoDB URIs with credentials", () => {
    expect(sanitizeMongoUri("mongodb://user:secret@mongo:27017/db?replicaSet=cpmis-rs")).toBe(
      "mongodb://[REDACTED]@mongo:27017/db?replicaSet=cpmis-rs"
    );
  });

  it("redacts sensitive query params but preserves safe ones", () => {
    expect(sanitizeUrl("/api/v1/cpmis/auth/reset-password?token=abc123&email=a%40b.com")).toBe(
      "/api/v1/cpmis/auth/reset-password?token=%5BREDACTED%5D&email=a%40b.com"
    );
  });

  it("redacts secret fields in structured metadata", () => {
    const redacted = redactValue({
      password: "p@ss",
      authorization: "Bearer abc",
      cookie: "sid=123",
      nested: { otp: "123456", ok: true },
      url: "/x?access_token=tok&projectId=123",
      mongo: "mongodb://u:p@host:27017/app",
    }) as Record<string, any>;

    expect(redacted.password).toBe("[REDACTED]");
    expect(redacted.authorization).toBe("[REDACTED]");
    expect(redacted.cookie).toBe("[REDACTED]");
    expect(redacted.nested.otp).toBe("[REDACTED]");
    expect(redacted.nested.ok).toBe(true);
    expect(String(redacted.url)).toContain("access_token=%5BREDACTED%5D");
    expect(String(redacted.url)).toContain("projectId=123");
    expect(String(redacted.mongo)).not.toContain("u:p@");
  });
});

describe("request context", () => {
  it("accepts safe request IDs and rejects unsafe ones", () => {
    expect(normalizeRequestId("req-123.abc:XYZ")).toBe("req-123.abc:XYZ");
    expect(normalizeRequestId("  abc  ")).toBe("abc");
    expect(normalizeRequestId("")).toBeNull();
    expect(normalizeRequestId("bad value with spaces")).toBeNull();
    expect(normalizeRequestId("bad\nvalue")).toBeNull();
    expect(normalizeRequestId("x".repeat(129))).toBeNull();
  });

  it("sanitizes request paths for logging", () => {
    expect(sanitizeRequestPath("/api/test?token=secret&projectId=all")).toBe("/api/test?token=%5BREDACTED%5D&projectId=all");
  });
});

describe("structured logger", () => {
  const originalEnv = process.env.NODE_ENV;
  let spy: any;

  beforeEach(() => {
    process.env.NODE_ENV = "development";
    spy = vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    spy.mockRestore();
    process.env.NODE_ENV = originalEnv;
  });

  it("emits machine-readable JSON with required fields and redaction", () => {
    logger.info("http.request", {
      requestId: "req-1",
      method: "GET",
      path: "/api/x?token=abc&ok=1",
      status: 200,
      durationMs: 12,
      authorization: "Bearer secret",
    });

    expect(spy).toHaveBeenCalledOnce();
    const line = spy.mock.calls[0][0];
    const entry = JSON.parse(String(line));
    expect(entry.level).toBe("info");
    expect(entry.event).toBe("http.request");
    expect(entry.service).toBe("cpmis-api");
    expect(entry.requestId).toBe("req-1");
    expect(entry.durationMs).toBe(12);
    expect(typeof entry.ts).toBe("string");
    expect(entry.meta.authorization).toBe("[REDACTED]");
    expect(entry.meta.path).toContain("token=%5BREDACTED%5D");
    expect(entry.meta.path).toContain("ok=1");
  });
});
