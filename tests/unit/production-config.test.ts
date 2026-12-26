import { afterEach, describe, expect, it, vi } from "vitest";

const ORIGINAL_ENV = { ...process.env };

async function loadConfig(env: Record<string, string | undefined>) {
  process.env = { ...ORIGINAL_ENV, ...env };
  vi.resetModules();
  return await import("../../backend/src/config.js");
}

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
  vi.resetModules();
});

describe("production config validation (Finding 5)", () => {
  it("requires explicit MONGODB_URI in production (no localhost fallback)", async () => {
    const mod = await loadConfig({
      NODE_ENV: "production",
      MONGODB_URI: "",
      VERTEXA_API_KEY: "k",
      CORS_ORIGINS: "https://app.example.com",
      INTERNAL_SERVICE_KEY: "i",
      OTP_EMAIL_PROVIDER: "smtp",
      SMTP_HOST: "smtp.example.com",
      SMTP_USER: "u",
      SMTP_PASS: "p",
      SMTP_FROM: "noreply@example.com",
      OTP_DEMO_FALLBACK: "false",
    });
    expect(mod.validateProductionConfig()).toContain("MONGODB_URI (explicit production value required)");
  });

  it("rejects localhost MONGODB_URI in production", async () => {
    const mod = await loadConfig({
      NODE_ENV: "production",
      MONGODB_URI: "mongodb://127.0.0.1:27017",
      VERTEXA_API_KEY: "k",
      CORS_ORIGINS: "https://app.example.com",
      INTERNAL_SERVICE_KEY: "i",
      OTP_EMAIL_PROVIDER: "smtp",
      SMTP_HOST: "smtp.example.com",
      SMTP_USER: "u",
      SMTP_PASS: "p",
      SMTP_FROM: "noreply@example.com",
      OTP_DEMO_FALLBACK: "false",
    });
    expect(mod.validateProductionConfig()).toContain("MONGODB_URI must not use localhost/127.0.0.1 in production");
  });

  it("accepts SMTP OTP provider in production (does not require Supabase)", async () => {
    const mod = await loadConfig({
      NODE_ENV: "production",
      MONGODB_URI: "mongodb://mongo:27017/?replicaSet=cpmis-rs&tls=true",
      VERTEXA_API_KEY: "k",
      CORS_ORIGINS: "https://app.example.com",
      INTERNAL_SERVICE_KEY: "i",
      OTP_EMAIL_PROVIDER: "smtp",
      SMTP_HOST: "smtp.example.com",
      SMTP_USER: "u",
      SMTP_PASS: "p",
      SMTP_FROM: "noreply@example.com",
      OTP_DEMO_FALLBACK: "false",
      SUPABASE_URL: "",
      SUPABASE_ANON_KEY: "",
    });
    expect(mod.validateProductionConfig()).toEqual([]);
  });

  it("accepts Supabase OTP provider in production", async () => {
    const mod = await loadConfig({
      NODE_ENV: "production",
      MONGODB_URI: "mongodb+srv://user:pass@cluster.example.net/db",
      VERTEXA_API_KEY: "k",
      CORS_ORIGINS: "https://app.example.com",
      INTERNAL_SERVICE_KEY: "i",
      OTP_EMAIL_PROVIDER: "supabase",
      SUPABASE_URL: "https://project.supabase.co",
      SUPABASE_ANON_KEY: "anon",
      OTP_DEMO_FALLBACK: "false",
    });
    expect(mod.validateProductionConfig()).toEqual([]);
  });

  it("requires an OTP provider when auto and none configured", async () => {
    const mod = await loadConfig({
      NODE_ENV: "production",
      MONGODB_URI: "mongodb://mongo:27017/?replicaSet=cpmis-rs",
      VERTEXA_API_KEY: "k",
      CORS_ORIGINS: "https://app.example.com",
      INTERNAL_SERVICE_KEY: "i",
      OTP_EMAIL_PROVIDER: "",
      SMTP_HOST: "",
      SUPABASE_URL: "",
      SUPABASE_ANON_KEY: "",
      OTP_DEMO_FALLBACK: "false",
    });
    expect(mod.validateProductionConfig().join(" ")).toMatch(/OTP provider config/);
  });
});
