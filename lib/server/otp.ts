/**
 * Email OTP challenges for portal self-signup.
 *
 * Challenges are short-lived, single-use, and bound to the portal + signup
 * payload. App-owned SMTP generates, emails, and verifies the code locally;
 * Supabase Auth email remains a fallback. In-memory storage keeps the flow
 * working without MongoDB, matching the rest of the preview persistence.
 */

import crypto from "node:crypto";
import {
  getMongoRuntime,
  requireCollectionInProduction,
  type PortalKey,
} from "@/lib/server/mongo";
import { sendEmailOtp, verifyEmailOtp } from "@/lib/server/email-otp";
import { sendSignupOtpEmail } from "@/lib/server/mailer";
import {
  demoOtpFallbackEnabled,
  generateOtp,
  resolveOtpDeliveryProvider,
} from "@/lib/server/otp-provider";
import { portals } from "@/lib/portals";

export type SignupOtpProvider = "supabase_email" | "smtp_email" | "demo";

export interface SignupChallenge {
  _id: string;
  portal: PortalKey;
  firstName: string;
  lastName: string;
  phone: string;
  email: string;
  passwordHash: string;
  /**
   * Used for locally generated SMTP and demo codes. Supabase-generated codes
   * are verified against Supabase and never stored here.
   */
  otpHash: string | null;
  /** Missing on legacy SMS challenges; treat those as local demo records. */
  provider?: SignupOtpProvider;
  createdAt: string;
  expiresAt: string;
  attempts: number;
  consumedAt: string | null;
  lastSentAt: string;
}

interface OtpMemory {
  challenges: Map<string, SignupChallenge>;
  indexesReady: boolean;
}

interface OtpGlobal {
  __cpmisOtp?: OtpMemory;
}

const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;
const RESEND_MIN_MS = 60 * 1000;

function memory(): OtpMemory {
  const g = globalThis as typeof globalThis & OtpGlobal;
  g.__cpmisOtp ??= { challenges: new Map(), indexesReady: false };
  return g.__cpmisOtp;
}

function hashOtp(challengeId: string, otp: string): string {
  return crypto.createHash("sha256").update(`${challengeId}:${otp}`).digest("hex");
}

function timingSafeEqualHex(a: string, b: string): boolean {
  const aa = Buffer.from(a, "hex");
  const bb = Buffer.from(b, "hex");
  if (aa.length !== bb.length) return false;
  return crypto.timingSafeEqual(aa, bb);
}

function normalizePhone(phone: string): string {
  return phone.replace(/[^\d+]/g, "").trim();
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

async function collection() {
  const runtime = await getMongoRuntime();
  const col = runtime?.dbs.administrator.collection<SignupChallenge>("otp_challenges") ?? null;
  if (col && !memory().indexesReady) {
    await col.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }).catch(() => undefined);
    await col.createIndex({ portal: 1, email: 1, consumedAt: 1 }).catch(() => undefined);
    memory().indexesReady = true;
  }
  return col;
}

export interface CreateOtpInput {
  portal: PortalKey;
  firstName: string;
  lastName: string;
  phone: string;
  email: string;
  passwordHash: string;
}

export type CreateOtpResult =
  | {
      ok: true;
      challengeId: string;
      expiresAt: string;
      delivery: "email" | "demo";
      demoOtp?: string;
    }
  | { ok: false; error: string; status: number };

export async function createSignupOtp(input: CreateOtpInput): Promise<CreateOtpResult> {
  const now = new Date();
  const email = normalizeEmail(input.email);
  const phone = normalizePhone(input.phone);
  const col = requireCollectionInProduction(await collection());
  const resolved = resolveOtpDeliveryProvider();
  if (resolved.error) {
    return { ok: false, status: 503, error: resolved.error };
  }
  const provider = resolved.provider;
  const demoFallback = demoOtpFallbackEnabled();

  // Basic resend throttling per portal+email/phone.
  const recentCutoff = new Date(now.getTime() - RESEND_MIN_MS).toISOString();
  if (col) {
    const recent = await col.findOne({
      portal: input.portal,
      consumedAt: null,
      expiresAt: { $gt: now.toISOString() },
      $or: [{ email }, { phone }],
      lastSentAt: { $gt: recentCutoff },
    });
    if (recent) {
      return { ok: false, status: 429, error: "An OTP was just sent. Please wait a minute before requesting another." };
    }
  } else {
    for (const c of memory().challenges.values()) {
      if (c.portal !== input.portal || c.consumedAt || c.expiresAt <= now.toISOString()) continue;
      if ((c.email === email || c.phone === phone) && c.lastSentAt > recentCutoff) {
        return { ok: false, status: 429, error: "An OTP was just sent. Please wait a minute before requesting another." };
      }
    }
  }

  const challengeId = crypto.randomUUID();
  const useDemo = provider === "demo";
  const localOtp = useDemo || provider === "smtp" ? generateOtp() : null;
  const portalLabel = portals.find((portal) => portal.id === input.portal)?.label ?? "CPMIS";
  const record: SignupChallenge = {
    _id: challengeId,
    portal: input.portal,
    firstName: input.firstName.trim(),
    lastName: input.lastName.trim(),
    phone,
    email,
    passwordHash: input.passwordHash,
    otpHash: localOtp ? hashOtp(challengeId, localOtp) : null,
    provider: useDemo ? "demo" : provider === "smtp" ? "smtp_email" : "supabase_email",
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + OTP_TTL_MS).toISOString(),
    attempts: 0,
    consumedAt: null,
    lastSentAt: now.toISOString(),
  };

  // Persist before sending: if storage fails, no code is sent that could never
  // be verified, and the caller sees a failure instead of a false success.
  if (col) {
    await col.insertOne(record);
  } else {
    memory().challenges.set(challengeId, record);
  }

  if (!useDemo) {
    const sent =
      provider === "smtp"
        ? await sendSignupOtpEmail({
            to: email,
            code: localOtp as string,
            portalLabel,
          })
        : await sendEmailOtp(email);
    if (!sent.ok) {
      const status =
        "status" in sent && typeof sent.status === "number" ? sent.status : 502;
      if (!demoFallback) {
        // Do not leave a challenge the user cannot verify.
        if (col) await col.deleteOne({ _id: challengeId }).catch(() => undefined);
        else memory().challenges.delete(challengeId);
        return { ok: false, status, error: sent.error };
      }

      // Delivery failed but the development demo fallback is enabled: convert
      // the challenge to a locally verified code so signup can continue.
      const fallbackOtp = generateOtp();
      const updated: SignupChallenge = {
        ...record,
        provider: "demo",
        otpHash: hashOtp(challengeId, fallbackOtp),
      };
      try {
        if (col) {
          await col.updateOne(
            { _id: challengeId },
            { $set: { provider: "demo", otpHash: updated.otpHash } },
          );
        } else {
          memory().challenges.set(challengeId, updated);
        }
      } catch {
        if (col) await col.deleteOne({ _id: challengeId }).catch(() => undefined);
        else memory().challenges.delete(challengeId);
        return { ok: false, status: 503, error: "Sign-up could not be started. Try again." };
      }
      return {
        ok: true,
        challengeId,
        expiresAt: record.expiresAt,
        delivery: "demo",
        demoOtp: fallbackOtp,
      };
    }
  }

  return {
    ok: true,
    challengeId,
    expiresAt: record.expiresAt,
    delivery: useDemo ? "demo" : "email",
    ...(useDemo && localOtp ? { demoOtp: localOtp } : {}),
  };
}

export type VerifyOtpResult =
  | { ok: true; challenge: SignupChallenge }
  | { ok: false; error: string; status: number };

export async function verifySignupOtp(challengeId: string, otp: string, portal: PortalKey): Promise<VerifyOtpResult> {
  const col = requireCollectionInProduction(await collection());
  let record: SignupChallenge | null = null;
  if (col) {
    record = (await col.findOne({ _id: challengeId })) ?? null;
  } else {
    record = memory().challenges.get(challengeId) ?? null;
  }

  if (!record || record.portal !== portal) {
    return { ok: false, status: 400, error: "Invalid or expired verification code." };
  }
  if (record.consumedAt) {
    return { ok: false, status: 400, error: "This verification code has already been used." };
  }
  if (new Date(record.expiresAt).getTime() <= Date.now()) {
    return { ok: false, status: 400, error: "This verification code has expired. Request a new one." };
  }
  if (record.attempts >= OTP_MAX_ATTEMPTS) {
    return { ok: false, status: 429, error: "Too many incorrect attempts. Request a new code." };
  }

  if (record.provider === "supabase_email") {
    const verified = await verifyEmailOtp(record.email, otp.trim());
    if (!verified.ok) {
      // Provider outages and provider-side throttling are not wrong codes, so
      // do not burn an attempt for them.
      if (verified.status >= 500 || verified.status === 429) {
        return { ok: false, status: verified.status, error: verified.error };
      }
      record.attempts += 1;
      if (col) {
        await col.updateOne({ _id: challengeId }, { $set: { attempts: record.attempts } });
      }
      return { ok: false, status: 400, error: "Incorrect verification code." };
    }
  } else {
    const match =
      Boolean(record.otpHash) &&
      timingSafeEqualHex(record.otpHash as string, hashOtp(challengeId, otp.trim()));
    if (!match) {
      record.attempts += 1;
      if (col) {
        await col.updateOne({ _id: challengeId }, { $set: { attempts: record.attempts } });
      }
      return { ok: false, status: 400, error: "Incorrect verification code." };
    }
  }

  record.consumedAt = new Date().toISOString();
  if (col) {
    await col.updateOne({ _id: challengeId }, { $set: { consumedAt: record.consumedAt } });
  }
  return { ok: true, challenge: record };
}

export function normalizeSignupPhone(phone: string): string {
  return normalizePhone(phone);
}

export function normalizeSignupEmail(email: string): string {
  return normalizeEmail(email);
}
