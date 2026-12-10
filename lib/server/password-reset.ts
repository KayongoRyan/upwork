import crypto from "node:crypto";
import {
  getMongoRuntime,
  requireCollectionInProduction,
  type PortalKey,
} from "@/lib/server/mongo";
import { sendEmailOtp, verifyEmailOtp } from "@/lib/server/email-otp";
import { sendPasswordResetOtpEmail } from "@/lib/server/mailer";
import {
  demoOtpFallbackEnabled,
  generateOtp,
  resolveOtpDeliveryProvider,
} from "@/lib/server/otp-provider";
import { portals } from "@/lib/portals";

export type PasswordResetProvider = "supabase_email" | "smtp_email" | "demo";

export interface PasswordResetChallenge {
  _id: string;
  portal: PortalKey;
  email: string;
  otpHash: string | null;
  provider?: PasswordResetProvider;
  createdAt: string;
  expiresAt: string;
  attempts: number;
  consumedAt: string | null;
  lastSentAt: string;
}

interface ResetMemory {
  challenges: Map<string, PasswordResetChallenge>;
  indexesReady: boolean;
}

interface ResetGlobal {
  __cpmisPasswordReset?: ResetMemory;
}

const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;
const RESEND_MIN_MS = 60 * 1000;

function memory(): ResetMemory {
  const g = globalThis as typeof globalThis & ResetGlobal;
  g.__cpmisPasswordReset ??= { challenges: new Map(), indexesReady: false };
  return g.__cpmisPasswordReset;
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

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

async function collection() {
  const runtime = await getMongoRuntime();
  const col =
    runtime?.dbs.administrator.collection<PasswordResetChallenge>("password_reset_challenges") ?? null;
  if (col && !memory().indexesReady) {
    await col.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }).catch(() => undefined);
    await col.createIndex({ portal: 1, email: 1, consumedAt: 1 }).catch(() => undefined);
    memory().indexesReady = true;
  }
  return col;
}

export type CreatePasswordResetResult =
  | {
      ok: true;
      challengeId: string;
      expiresAt: string;
      delivery: "email" | "demo";
      demoOtp?: string;
    }
  | { ok: false; error: string; status: number };

export async function createPasswordResetOtp(input: {
  portal: PortalKey;
  email: string;
}): Promise<CreatePasswordResetResult> {
  const now = new Date();
  const email = normalizeEmail(input.email);
  const col = requireCollectionInProduction(await collection());
  const resolved = resolveOtpDeliveryProvider();
  if (resolved.error) {
    return { ok: false, status: 503, error: resolved.error };
  }
  const provider = resolved.provider;
  const demoFallback = demoOtpFallbackEnabled();

  const recentCutoff = new Date(now.getTime() - RESEND_MIN_MS).toISOString();
  if (col) {
    const recent = await col.findOne({
      portal: input.portal,
      email,
      consumedAt: null,
      expiresAt: { $gt: now.toISOString() },
      lastSentAt: { $gt: recentCutoff },
    });
    if (recent) {
      return {
        ok: false,
        status: 429,
        error: "A reset code was just sent. Please wait a minute before requesting another.",
      };
    }
  } else {
    for (const c of memory().challenges.values()) {
      if (c.portal !== input.portal || c.email !== email || c.consumedAt || c.expiresAt <= now.toISOString()) continue;
      if (c.lastSentAt > recentCutoff) {
        return {
          ok: false,
          status: 429,
          error: "A reset code was just sent. Please wait a minute before requesting another.",
        };
      }
    }
  }

  const challengeId = crypto.randomUUID();
  const useDemo = provider === "demo";
  const localOtp = useDemo || provider === "smtp" ? generateOtp() : null;
  const portalLabel = portals.find((portal) => portal.id === input.portal)?.label ?? "CPMIS";
  const record: PasswordResetChallenge = {
    _id: challengeId,
    portal: input.portal,
    email,
    otpHash: localOtp ? hashOtp(challengeId, localOtp) : null,
    provider: useDemo ? "demo" : provider === "smtp" ? "smtp_email" : "supabase_email",
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + OTP_TTL_MS).toISOString(),
    attempts: 0,
    consumedAt: null,
    lastSentAt: now.toISOString(),
  };

  if (col) {
    await col.insertOne(record);
  } else {
    memory().challenges.set(challengeId, record);
  }

  if (!useDemo) {
    const sent =
      provider === "smtp"
        ? await sendPasswordResetOtpEmail({
            to: email,
            code: localOtp as string,
            portalLabel,
          })
        : await sendEmailOtp(email, { createUser: true });
    if (!sent.ok) {
      const status =
        "status" in sent && typeof sent.status === "number" ? sent.status : 502;
      if (!demoFallback) {
        if (col) await col.deleteOne({ _id: challengeId }).catch(() => undefined);
        else memory().challenges.delete(challengeId);
        return { ok: false, status, error: sent.error };
      }
      const fallbackOtp = generateOtp();
      const updated: PasswordResetChallenge = {
        ...record,
        provider: "demo",
        otpHash: hashOtp(challengeId, fallbackOtp),
      };
      try {
        if (col) {
          await col.updateOne({ _id: challengeId }, { $set: { provider: "demo", otpHash: updated.otpHash } });
        } else {
          memory().challenges.set(challengeId, updated);
        }
      } catch {
        if (col) await col.deleteOne({ _id: challengeId }).catch(() => undefined);
        else memory().challenges.delete(challengeId);
        return { ok: false, status: 503, error: "Password reset could not be started. Try again." };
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

export type VerifyPasswordResetResult =
  | { ok: true; challenge: PasswordResetChallenge }
  | { ok: false; error: string; status: number };

export async function verifyPasswordResetOtp(
  challengeId: string,
  otp: string,
  portal: PortalKey,
): Promise<VerifyPasswordResetResult> {
  const col = requireCollectionInProduction(await collection());
  let record: PasswordResetChallenge | null = null;
  if (col) {
    record = (await col.findOne({ _id: challengeId })) ?? null;
  } else {
    record = memory().challenges.get(challengeId) ?? null;
  }

  if (!record || record.portal !== portal) {
    return { ok: false, status: 400, error: "Invalid or expired reset code." };
  }
  if (record.consumedAt) {
    return { ok: false, status: 400, error: "This reset code has already been used." };
  }
  if (new Date(record.expiresAt).getTime() <= Date.now()) {
    return { ok: false, status: 400, error: "This reset code has expired. Request a new one." };
  }
  if (record.attempts >= OTP_MAX_ATTEMPTS) {
    return { ok: false, status: 429, error: "Too many incorrect attempts. Request a new code." };
  }

  if (record.provider === "supabase_email") {
    const verified = await verifyEmailOtp(record.email, otp.trim());
    if (!verified.ok) {
      if (verified.status >= 500 || verified.status === 429) {
        return { ok: false, status: verified.status, error: verified.error };
      }
      record.attempts += 1;
      if (col) {
        await col.updateOne({ _id: challengeId }, { $set: { attempts: record.attempts } });
      }
      return { ok: false, status: 400, error: "Incorrect reset code." };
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
      return { ok: false, status: 400, error: "Incorrect reset code." };
    }
  }

  record.consumedAt = new Date().toISOString();
  if (col) {
    await col.updateOne({ _id: challengeId }, { $set: { consumedAt: record.consumedAt } });
  }
  return { ok: true, challenge: record };
}
