import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mailer = vi.hoisted(() => ({
  smtpConfigured: vi.fn(() => false),
  sendSignupOtpEmail: vi.fn(
    async (input: {
      to: string;
      code: string;
      portalLabel: string;
    }): Promise<{ ok: true } | { ok: false; error: string }> => {
      void input;
      return { ok: true };
    },
  ),
  sendPasswordResetOtpEmail: vi.fn(
    async (input: {
      to: string;
      code: string;
      portalLabel: string;
    }): Promise<{ ok: true } | { ok: false; error: string }> => {
      void input;
      return { ok: true };
    },
  ),
  sendPasswordResetConfirmationEmail: vi.fn(
    async (to: string): Promise<{ ok: true } | { ok: false; error: string }> => {
      void to;
      return { ok: true };
    },
  ),
}));

vi.mock("@/lib/server/mongo", () => ({
  getMongoRuntime: vi.fn(async () => null),
  requireCollectionInProduction: <T,>(value: T) => value,
  PersistenceError: class PersistenceError extends Error {},
}));

vi.mock("@/lib/server/mailer", () => mailer);

import { createPasswordResetOtp, verifyPasswordResetOtp } from "@/lib/server/password-reset";

const input = {
  portal: "administrator" as const,
  email: "person@example.com",
};

function resetResetMemory() {
  delete (globalThis as { __cpmisPasswordReset?: unknown }).__cpmisPasswordReset;
}

beforeEach(() => {
  resetResetMemory();
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_ANON_KEY;
  delete process.env.SUPABASE_PUBLISHABLE_KEY;
  delete process.env.SUPABASE_EMAIL_OTP_TIMEOUT_MS;
  delete process.env.OTP_DEMO_FALLBACK;
  delete process.env.OTP_EMAIL_PROVIDER;
  delete process.env.SMTP_HOST;
  delete process.env.SMTP_PORT;
  delete process.env.SMTP_USER;
  delete process.env.SMTP_PASS;
  delete process.env.SMTP_FROM;
  delete process.env.SMTP_FROM_NAME;
  mailer.smtpConfigured.mockReturnValue(false);
  mailer.sendPasswordResetOtpEmail.mockReset();
  mailer.sendPasswordResetOtpEmail.mockResolvedValue({ ok: true });
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetResetMemory();
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_ANON_KEY;
  delete process.env.SUPABASE_PUBLISHABLE_KEY;
  delete process.env.SUPABASE_EMAIL_OTP_TIMEOUT_MS;
  delete process.env.OTP_DEMO_FALLBACK;
  delete process.env.OTP_EMAIL_PROVIDER;
  delete process.env.SMTP_HOST;
  delete process.env.SMTP_PORT;
  delete process.env.SMTP_USER;
  delete process.env.SMTP_PASS;
  delete process.env.SMTP_FROM;
  delete process.env.SMTP_FROM_NAME;
});

describe("password reset OTP challenges", () => {
  it("requires an email provider when the demo fallback is off", async () => {
    process.env.OTP_DEMO_FALLBACK = "false";
    const created = await createPasswordResetOtp(input);
    expect(created.ok).toBe(false);
    if (created.ok) return;
    expect(created.status).toBe(503);
    expect(created.error).toContain("SUPABASE_URL");
  });

  it("sends a locally generated code through app-owned SMTP and verifies it locally", async () => {
    process.env.OTP_EMAIL_PROVIDER = "smtp";
    process.env.OTP_DEMO_FALLBACK = "false";
    mailer.smtpConfigured.mockReturnValue(true);

    const created = await createPasswordResetOtp(input);
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.delivery).toBe("email");
    expect(created.demoOtp).toBeUndefined();
    expect(mailer.sendPasswordResetOtpEmail).toHaveBeenCalledTimes(1);

    const sent = mailer.sendPasswordResetOtpEmail.mock.calls[0][0];
    expect(sent.to).toBe(input.email);
    expect(sent.code).toMatch(/^\d{6}$/);
    expect(sent.portalLabel).toContain("Administrator");

    const verified = await verifyPasswordResetOtp(created.challengeId, sent.code, input.portal);
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    expect(verified.challenge.provider).toBe("smtp_email");
  });

  it("falls back to a demo code when SMTP delivery fails and the fallback is on", async () => {
    process.env.OTP_EMAIL_PROVIDER = "smtp";
    process.env.OTP_DEMO_FALLBACK = "true";
    mailer.smtpConfigured.mockReturnValue(true);
    mailer.sendPasswordResetOtpEmail.mockResolvedValue({ ok: false, error: "smtp down" });

    const created = await createPasswordResetOtp(input);
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.delivery).toBe("demo");
    expect(created.demoOtp).toMatch(/^\d{6}$/);

    const verified = await verifyPasswordResetOtp(
      created.challengeId,
      created.demoOtp as string,
      input.portal,
    );
    expect(verified.ok).toBe(true);
  });
});
