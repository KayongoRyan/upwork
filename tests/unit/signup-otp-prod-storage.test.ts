import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/server/mongo", () => ({
  getMongoRuntime: vi.fn(async () => null),
  requireCollectionInProduction: <T,>(value: T) => {
    if (!value) throw new Error("MongoDB is required in production.");
    return value;
  },
  PersistenceError: class PersistenceError extends Error {},
}));

vi.mock("@/lib/server/mailer", () => ({
  smtpConfigured: vi.fn(() => true),
  sendSignupOtpEmail: vi.fn(async () => ({ ok: true })),
}));

import { createSignupOtp } from "@/lib/server/otp";

beforeEach(() => {
  delete (globalThis as { __cpmisOtp?: unknown }).__cpmisOtp;
  process.env.OTP_EMAIL_PROVIDER = "smtp";
  process.env.SMTP_HOST = "smtp.example.com";
  process.env.SMTP_PORT = "465";
  process.env.SMTP_USER = "u";
  process.env.SMTP_PASS = "p";
  process.env.SMTP_FROM = "noreply@example.com";
});

afterEach(() => {
  delete (globalThis as { __cpmisOtp?: unknown }).__cpmisOtp;
  delete process.env.OTP_EMAIL_PROVIDER;
  delete process.env.SMTP_HOST;
  delete process.env.SMTP_PORT;
  delete process.env.SMTP_USER;
  delete process.env.SMTP_PASS;
  delete process.env.SMTP_FROM;
});

describe("signup OTP production durability", () => {
  it("fails when durable Mongo storage is unavailable in production mode", async () => {
    await expect(createSignupOtp({
      portal: "project_manager",
      firstName: "A",
      lastName: "B",
      phone: "+250700000003",
      email: "c@example.com",
      passwordHash: "hash",
    })).rejects.toThrow("MongoDB is required in production.");
  });
});
