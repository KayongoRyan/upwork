import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const { sanitizeUrl, sanitizeText, sanitizeStack, createLogError } = require("../../lib/server-log-sanitizer.cjs");

describe("frontend server log sanitizer", () => {
  it("drops query strings and fragments from relative and absolute URLs", () => {
    expect(sanitizeUrl("/admin/reset-password?token=abc123&email=a%40b.com")).toBe("/admin/reset-password");
    expect(sanitizeUrl("/callback#access_token=secret")).toBe("/callback");
    expect(sanitizeUrl("https://app.example.com/cb?code=xyz&state=1")).toBe("https://app.example.com/cb");
  });

  it("redacts MongoDB credentials and URI query options", () => {
    const out = sanitizeText("connect mongodb://admin:supersecret@mongo:27017/db?authSource=admin failed");
    expect(out).not.toContain("admin:supersecret");
    expect(out).not.toContain("supersecret");
    expect(out).not.toContain("authSource");
    expect(out).toContain("mongodb://[REDACTED]@mongo:27017/db");
  });

  it("redacts freeform secrets and PII", () => {
    const out = sanitizeText(
      'Authorization: Bearer abc.def.ghi {"password": "hunter2", "email": "a@b.com", "status": "queued"}',
    );
    expect(out).not.toContain("abc.def.ghi");
    expect(out).not.toContain("hunter2");
    expect(out).not.toContain("a@b.com");
    expect(out).toContain("[REDACTED]");
    expect(out).toContain("queued");
  });

  it("caps sanitized stacks at 8 KB", () => {
    const stack = `Error: boom\n${"at frame (https://app.example.com/x?token=secret)\n".repeat(500)}`;
    const out = sanitizeStack(stack);
    expect(out.length).toBeLessThanOrEqual(8193);
    expect(out.endsWith("…")).toBe(true);
    expect(out).not.toContain("token=secret");
  });

  it("includes a sanitized stack in development logs only", () => {
    const devSink = { error: vi.fn() };
    const prodSink = { error: vi.fn() };
    const error = new Error("request failed for mongodb://admin:supersecret@mongo:27017/db?authSource=admin");
    error.stack = [
      "Error: request failed password=hunter2 Authorization: Bearer abc.def.ghi",
      "    at handler (https://app.example.com/callback?code=xyz&state=1:10:5)",
    ].join("\n");

    createLogError({ dev: true, sink: devSink })("[server] request error", error, { method: "GET" });
    createLogError({ dev: false, sink: prodSink })("[server] request error", error, { method: "GET" });

    const devPayload = JSON.stringify(devSink.error.mock.calls[0]);
    expect(devPayload).not.toContain("hunter2");
    expect(devPayload).not.toContain("abc.def.ghi");
    expect(devPayload).not.toContain("supersecret");
    expect(devPayload).not.toContain("code=xyz");
    expect(devPayload).toContain("https://app.example.com/callback");
    expect(devPayload).toContain("[REDACTED]");
    expect(devPayload).toContain('"method":"GET"');

    const prodPayload = JSON.stringify(prodSink.error.mock.calls[0]);
    expect(prodPayload).not.toContain("hunter2");
    expect(prodPayload).not.toContain("supersecret");
    expect(prodPayload).not.toContain("stack");
    expect(prodPayload).toContain("[REDACTED]");
  });

  it("sanitizes non-Error values without throwing", () => {
    const sink = { error: vi.fn() };
    createLogError({ dev: true, sink })("boom", "password=hunter2");
    const payload = JSON.stringify(sink.error.mock.calls[0]);
    expect(payload).not.toContain("hunter2");
    expect(payload).not.toContain("stack");
  });
});
