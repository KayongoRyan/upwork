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
  /** Set when account creation is in progress; prevents concurrent reuse without permanently consuming on failure. */
  reservedAt?: string | null;
  reservationId?: string | null;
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

async function loadSignupChallenge(challengeId: string, portal: PortalKey) {
  const col = requireCollectionInProduction(await collection());
  let record: SignupChallenge | null = null;
  if (col) {
    record = (await col.findOne({ _id: challengeId })) ?? null;
  } else {
    record = memory().challenges.get(challengeId) ?? null;
  }
  if (!record || record.portal !== portal) return { col, record: null as SignupChallenge | null };
  return { col, record };
}

function challengeActive(record: SignupChallenge): { ok: true } | { ok: false; status: number; error: string } {
  if (record.consumedAt) return { ok: false, status: 400, error: "This verification code has already been used." };
  if (record.reservedAt) return { ok: false, status: 409, error: "This verification code is already being used. If sign-up did not complete, request a new code." };
  if (new Date(record.expiresAt).getTime() <= Date.now()) return { ok: false, status: 400, error: "This verification code has expired. Request a new one." };
  if (record.attempts >= OTP_MAX_ATTEMPTS) return { ok: false, status: 429, error: "Too many incorrect attempts. Request a new code." };
  return { ok: true };
}

/**
 * Validates an OTP without consuming it.
 * Safe to call before account creation: if creation fails, the code remains usable.
 */
export async function checkSignupOtp(challengeId: string, otp: string, portal: PortalKey): Promise<VerifyOtpResult> {
  const { col, record } = await loadSignupChallenge(challengeId, portal);
  if (!record) {
    return { ok: false, status: 400, error: "Invalid or expired verification code." };
  }
  const active = challengeActive(record);
  if (!active.ok) return active;

  if (record.provider === "supabase_email") {
    const verified = await verifyEmailOtp(record.email, otp.trim());
    if (!verified.ok) {
      if (verified.status >= 500 || verified.status === 429) {
        return { ok: false, status: verified.status, error: verified.error };
      }
      record.attempts += 1;
      if (col) await col.updateOne({ _id: challengeId }, { $set: { attempts: record.attempts } });
      return { ok: false, status: 400, error: "Incorrect verification code." };
    }
  } else {
    const match =
      Boolean(record.otpHash) &&
      timingSafeEqualHex(record.otpHash as string, hashOtp(challengeId, otp.trim()));
    if (!match) {
      record.attempts += 1;
      if (col) await col.updateOne({ _id: challengeId }, { $set: { attempts: record.attempts } });
      return { ok: false, status: 400, error: "Incorrect verification code." };
    }
  }

  return { ok: true, challenge: record };
}

/**
 * Validates the OTP and atomically reserves the challenge for account creation.
 * Reservation prevents concurrent reuse without permanently consuming on failure.
 */
export async function reserveSignupOtp(
  challengeId: string,
  otp: string,
  portal: PortalKey,
): Promise<VerifyOtpResult & { reservationId?: string }> {
  const checked = await checkSignupOtp(challengeId, otp, portal);
  if (!checked.ok) return checked;

  const col = requireCollectionInProduction(await collection());
  const reservationId = crypto.randomUUID();
  const now = new Date().toISOString();
  if (col) {
    const result = await col.updateOne(
      { _id: challengeId, portal, consumedAt: null, reservedAt: null, expiresAt: { $gt: now } },
      { $set: { reservedAt: now, reservationId } },
    );
    if (result.modifiedCount !== 1) {
      return { ok: false, status: 409, error: "This verification code is already being used. Request a new code if sign-up did not complete." };
    }
  } else {
    const record = memory().challenges.get(challengeId);
    if (!record || record.portal !== portal || record.consumedAt || record.reservedAt || record.expiresAt <= now) {
      return { ok: false, status: 409, error: "This verification code is already being used. Request a new code if sign-up did not complete." };
    }
    record.reservedAt = now;
    record.reservationId = reservationId;
  }

  return { ok: true, challenge: { ...checked.challenge, reservedAt: now, reservationId }, reservationId };
}

/** Releases a reservation after a failed account-creation attempt so the user can retry. */
export async function releaseSignupOtpReservation(challengeId: string, portal: PortalKey, reservationId: string): Promise<void> {
  const col = requireCollectionInProduction(await collection());
  if (col) {
    await col.updateOne(
      { _id: challengeId, portal, consumedAt: null, reservationId },
      { $set: { reservedAt: null, reservationId: null } },
    );
    return;
  }
  const record = memory().challenges.get(challengeId);
  if (record && record.portal === portal && !record.consumedAt && record.reservationId === reservationId) {
    record.reservedAt = null;
    record.reservationId = null;
  }
}

/** Atomically finalizes a reserved OTP after account creation succeeds. */
export async function finalizeSignupOtp(challengeId: string, portal: PortalKey, reservationId: string): Promise<boolean> {
  const col = requireCollectionInProduction(await collection());
  const now = new Date().toISOString();
  if (col) {
    const result = await col.updateOne(
      { _id: challengeId, portal, consumedAt: null, reservationId },
      { $set: { consumedAt: now, reservedAt: now } },
    );
    return result.modifiedCount === 1;
  }
  const record = memory().challenges.get(challengeId);
  if (!record || record.portal !== portal || record.consumedAt || record.reservationId !== reservationId) return false;
  record.consumedAt = now;
  record.reservedAt = now;
  return true;
}

/** Atomically consumes a previously validated OTP. Returns false if it was already consumed/invalid. */
export async function getSignupOtpChallenge(challengeId: string, portal: PortalKey): Promise<SignupChallenge | null> {
  const { record } = await loadSignupChallenge(challengeId, portal);
  return record;
}

export async function resendSignupOtp(challengeId: string, portal: PortalKey): Promise<CreateOtpResult> {
  const { col, record } = await loadSignupChallenge(challengeId, portal);
  if (!record) return { ok: false, status: 400, error: "Verification session not found. Please start signup again." };
  if (record.consumedAt) return { ok: false, status: 400, error: "This verification code has already been used." };

  const now = new Date();
  const recentCutoff = new Date(now.getTime() - RESEND_MIN_MS).toISOString();
  if (record.lastSentAt > recentCutoff) {
    return { ok: false, status: 429, error: "A code was just sent. Please wait a minute before requesting another." };
  }

  const resolved = resolveOtpDeliveryProvider();
  if (resolved.error) return { ok: false, status: 503, error: resolved.error };
  const provider = resolved.provider;
  const demoFallback = demoOtpFallbackEnabled();
  const useDemo = provider === "demo";
  const localOtp = useDemo || provider === "smtp" ? generateOtp() : null;
  const portalLabel = portals.find((p) => p.id === portal)?.label ?? "CPMIS";

  const patch: Partial<SignupChallenge> = {
    otpHash: localOtp ? hashOtp(challengeId, localOtp) : null,
    provider: useDemo ? "demo" : provider === "smtp" ? "smtp_email" : "supabase_email",
    attempts: 0,
    lastSentAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + OTP_TTL_MS).toISOString(),
    reservedAt: null,
    reservationId: null,
  };

  // Persist patch before sending.
  if (col) {
    await col.updateOne({ _id: challengeId, portal }, { $set: patch });
  } else {
    Object.assign(record, patch);
  }

  if (!useDemo) {
    const sent = provider === "smtp"
      ? await sendSignupOtpEmail({ to: record.email, code: localOtp as string, portalLabel })
      : await sendEmailOtp(record.email);
    if (!sent.ok) {
      const status = "status" in sent && typeof sent.status === "number" ? sent.status : 502;
      if (!demoFallback) return { ok: false, status, error: sent.error };
      const fallbackOtp = generateOtp();
      const fallbackPatch = { provider: "demo" as const, otpHash: hashOtp(challengeId, fallbackOtp), lastSentAt: now.toISOString(), expiresAt: patch.expiresAt };
      if (col) await col.updateOne({ _id: challengeId, portal }, { $set: fallbackPatch });
      else Object.assign(record, fallbackPatch);
      return { ok: true, challengeId, expiresAt: String(patch.expiresAt), delivery: "demo", demoOtp: fallbackOtp };
    }
  }

  return { ok: true, challengeId, expiresAt: String(patch.expiresAt), delivery: useDemo ? "demo" : "email", ...(useDemo ? { demoOtp: localOtp as string } : {}) };
}

export async function consumeSignupOtp(challengeId: string, portal: PortalKey): Promise<boolean> {
  const col = requireCollectionInProduction(await collection());
  const now = new Date().toISOString();
  if (col) {
    const result = await col.updateOne(
      { _id: challengeId, portal, consumedAt: null, expiresAt: { $gt: now } },
      { $set: { consumedAt: now } },
    );
    return result.modifiedCount === 1;
  }
  const record = memory().challenges.get(challengeId);
  if (!record || record.portal !== portal || record.consumedAt || record.expiresAt <= now) return false;
  record.consumedAt = now;
  return true;
}

/** Backward-compatible: validate and consume in one call. */
export async function verifySignupOtp(challengeId: string, otp: string, portal: PortalKey): Promise<VerifyOtpResult> {
  const reserved = await reserveSignupOtp(challengeId, otp, portal);
  if (!reserved.ok) return reserved;
  const reservationId = (reserved as { reservationId?: string }).reservationId as string;
  const finalized = await finalizeSignupOtp(challengeId, portal, reservationId);
  if (!finalized) {
    return { ok: false, status: 400, error: "This verification code has already been used." };
  }
  return { ok: true, challenge: { ...reserved.challenge, consumedAt: new Date().toISOString() } };
}

export function normalizeSignupPhone(phone: string): string {
  return normalizePhone(phone);
}

export function normalizeSignupEmail(email: string): string {
  return normalizeEmail(email);
}
