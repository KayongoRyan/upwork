/**
 * Shared email OTP delivery selection.
 *
 * App-owned SMTP is preferred when configured because it gives us full control
 * over the message body (the Supabase default templates only contain a
 * confirmation link unless `{{ .Token }}` is added). Supabase Auth remains a
 * supported fallback for deployments that already use it.
 *
 * `OTP_EMAIL_PROVIDER` may be set to `smtp`, `supabase`, or `demo` to force a
 * provider. When it is unset, SMTP wins if configured, then Supabase, then the
 * development-only demo fallback.
 */

import crypto from "node:crypto";
import { emailOtpConfigured } from "@/lib/server/email-otp";
import { smtpConfigured } from "@/lib/server/mailer";

export type OtpDeliveryProvider = "smtp" | "supabase" | "demo";

export interface OtpProviderResolution {
  provider: OtpDeliveryProvider;
  error?: string;
}

const NOT_CONFIGURED =
  "Email OTP is not configured. Set SMTP_HOST, SMTP_USER, SMTP_PASS, and SMTP_FROM, or SUPABASE_URL and SUPABASE_ANON_KEY.";

/** Demo delivery is a development escape hatch, never a production fallback. */
export function demoOtpFallbackEnabled(): boolean {
  return process.env.OTP_DEMO_FALLBACK === "true" && process.env.NODE_ENV !== "production";
}

export function resolveOtpDeliveryProvider(): OtpProviderResolution {
  const requested = (process.env.OTP_EMAIL_PROVIDER ?? "").trim().toLowerCase();

  if (requested && requested !== "auto") {
    if (requested === "smtp") {
      return smtpConfigured()
        ? { provider: "smtp" }
        : {
            provider: "smtp",
            error:
              "Email OTP is not configured. Set SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, and SMTP_FROM.",
          };
    }
    if (requested === "supabase") {
      return emailOtpConfigured()
        ? { provider: "supabase" }
        : {
            provider: "supabase",
            error:
              "Email OTP is not configured. Set SUPABASE_URL and SUPABASE_ANON_KEY (or SUPABASE_PUBLISHABLE_KEY).",
          };
    }
    if (requested === "demo") {
      return demoOtpFallbackEnabled()
        ? { provider: "demo" }
        : {
            provider: "demo",
            error: "Demo OTP delivery is disabled. Set OTP_DEMO_FALLBACK=true only in development.",
          };
    }
    return {
      provider: "demo",
      error: `Unsupported OTP_EMAIL_PROVIDER "${requested}". Use smtp, supabase, or demo.`,
    };
  }

  if (smtpConfigured()) return { provider: "smtp" };
  if (emailOtpConfigured()) return { provider: "supabase" };
  if (demoOtpFallbackEnabled()) return { provider: "demo" };
  return { provider: "demo", error: NOT_CONFIGURED };
}

/** 6 digits, cryptographically random. */
export function generateOtp(): string {
  const n = crypto.randomInt(0, 1_000_000);
  return String(n).padStart(6, "0");
}
