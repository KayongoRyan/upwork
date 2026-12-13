import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { logger, redactValue, sanitizeFreeformText, sanitizeMongoUri, sanitizeStack, sanitizeUrl } from "../../backend/src/lib/logger";
import { normalizeRequestId, sanitizeRequestPath } from "../../backend/src/middleware/requestContext.js";

describe("observability redaction", () => {
  it("sanitizes MongoDB URIs with credentials", () => {
    expect(sanitizeMongoUri("mongodb://user:secret@mongo:27017/db?replicaSet=cpmis-rs")).toBe(
      "mongodb://[REDACTED]@mongo:27017/db?replicaSet=cpmis-rs"
    );
  });

  it("drops query strings by default when sanitizing URLs/paths", () => {
    expect(sanitizeUrl("/api/v1/cpmis/auth/reset-password?token=abc123&email=a%40b.com")).toBe(
      "/api/v1/cpmis/auth/reset-password"
    );
  });

  it("redacts secret and PII fields in structured metadata", () => {
    const redacted = redactValue({
      password: "p@ss",
      authorization: "Bearer abc",
      cookie: "sid=123",
      nested: { otp: "123456", ok: true, email: "a@b.com", phone: "+250700000000", resetCode: "1234", verificationCode: "9999", credential: "cred" },
      url: "/x?access_token=tok&projectId=123",
      mongo: "mongodb://u:p@host:27017/app",
    }) as Record<string, any>;

    expect(redacted.password).toBe("[REDACTED]");
    expect(redacted.authorization).toBe("[REDACTED]");
    expect(redacted.cookie).toBe("[REDACTED]");
    expect(redacted.nested.otp).toBe("[REDACTED]");
    expect(redacted.nested.email).toBe("[REDACTED]");
    expect(redacted.nested.phone).toBe("[REDACTED]");
    expect(redacted.nested.resetCode).toBe("[REDACTED]");
    expect(redacted.nested.verificationCode).toBe("[REDACTED]");
    expect(redacted.nested.credential).toBe("[REDACTED]");
    expect(redacted.nested.ok).toBe(true);
    // query strings are dropped by default
    expect(String(redacted.url)).toBe("/x");
    expect(String(redacted.mongo)).not.toContain("u:p@");
  });

  it("redacts multi-word and quoted freeform secrets", () => {
    const out = sanitizeFreeformText(
      'Authorization: Bearer abc.def.ghi, {"password": "hunter2", "ok": true}'
    );
    expect(out).not.toContain("abc.def.ghi");
    expect(out).not.toContain("hunter2");
    expect(out).toContain("[REDACTED]");
    expect(out).toContain("true");
  });

  it("drops URL credentials and query strings in freeform text", () => {
    const out = sanitizeFreeformText(
      "fetch https://user:pass@api.example.com/cb?token=abc&x=1 failed"
    );
    expect(out).not.toContain("user:pass");
    expect(out).not.toContain("token=abc");
    expect(out).toContain("https://api.example.com/cb");
  });

  it("sanitizes stack traces and drops URL query strings", () => {
    const out = sanitizeStack(
      [
        "Error: request failed password=hunter2 Authorization: Bearer abc.def.ghi",
        "    at handler (https://app.example.com/callback?code=xyz&state=1:10:5)",
        "    at run (mongodb://admin:supersecret@mongo:27017/db?authSource=admin)",
      ].join("\n")
    );
    expect(out).not.toContain("hunter2");
    expect(out).not.toContain("abc.def.ghi");
    expect(out).not.toContain("supersecret");
    expect(out).not.toContain("admin:supersecret");
    expect(out).not.toContain("code=xyz");
    expect(out).not.toContain("authSource");
    expect(out).toContain("https://app.example.com/callback");
    expect(out).toContain("[REDACTED]");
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

  it("drops query strings from request paths by default", () => {
    expect(sanitizeRequestPath("/api/test?token=secret&projectId=all")).toBe("/api/test");
  });
});

describe("structured logger", () => {
  const originalEnv = process.env.NODE_ENV;
  const setNodeEnv = (value: string | undefined) => {
    (process.env as Record<string, string | undefined>).NODE_ENV = value;
  };
  let spy: any;
  let errorSpy: any;

  beforeEach(() => {
    setNodeEnv("development");
    spy = vi.spyOn(console, "log").mockImplementation(() => {});
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    spy.mockRestore();
    errorSpy.mockRestore();
    setNodeEnv(originalEnv);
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
    // query strings are dropped by default (no token leakage)
    expect(entry.meta.path).toBe("/api/x");
  });

  it("sanitizes error stacks in development", () => {
    const err = new Error(
      "request failed for mongodb://admin:supersecret@mongo:27017/db?authSource=admin"
    );
    err.stack = [
      "Error: request failed password=hunter2 Authorization: Bearer abc.def.ghi",
      "    at handler (https://app.example.com/callback?code=xyz&state=1:10:5)",
      "    at run (mongodb://admin:supersecret@mongo:27017/db?authSource=admin)",
    ].join("\n");

    logger.error("test.failure", err);

    expect(errorSpy).toHaveBeenCalledOnce();
    const entry = JSON.parse(String(errorSpy.mock.calls[0][0]));
    const dumped = JSON.stringify(entry);
    expect(dumped).not.toContain("hunter2");
    expect(dumped).not.toContain("abc.def.ghi");
    expect(dumped).not.toContain("supersecret");
    expect(dumped).not.toContain("admin:supersecret");
    expect(dumped).not.toContain("code=xyz");
    expect(dumped).not.toContain("authSource");
    expect(entry.meta.error.message).toContain("[REDACTED]");
    expect(entry.meta.error.stack).toContain("[REDACTED]");
    expect(entry.meta.error.stack).toContain("https://app.example.com/callback");
  });

  it("omits error stacks in production", () => {
    setNodeEnv("production");
    logger.error("test.failure", new Error("password=hunter2"));

    expect(errorSpy).toHaveBeenCalledOnce();
    const entry = JSON.parse(String(errorSpy.mock.calls[0][0]));
    expect(entry.meta.error.stack).toBeUndefined();
    expect(JSON.stringify(entry)).not.toContain("hunter2");
  });
});
