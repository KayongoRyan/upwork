import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const createIndex = vi.fn(async () => "ok");
const insertOne = vi.fn(async () => ({ insertedId: "1" }));
const updateOne = vi.fn(async () => ({ modifiedCount: 1 }));
const findOne = vi.fn(async () => null);
const deleteOne = vi.fn(async () => ({ deletedCount: 1 }));

const collection = { createIndex, insertOne, updateOne, findOne, deleteOne };

vi.mock("@/lib/server/mongo", () => ({
  getMongoRuntime: vi.fn(async () => ({
    client: {},
    dbs: {
      administrator: { collection: () => collection },
      project_manager: { collection: () => collection },
      site_engineer: { collection: () => collection },
      quantity_surveyor: { collection: () => collection },
    },
  })),
  requireCollectionInProduction: <T,>(value: T) => {
    if (!value) throw new Error("MongoDB is required in production.");
    return value;
  },
  PersistenceError: class PersistenceError extends Error {},
}));

vi.mock("@/lib/server/mailer", () => ({
  smtpConfigured: vi.fn(() => true),
  sendSignupOtpEmail: vi.fn(async () => ({ ok: true })),
  sendPasswordResetOtpEmail: vi.fn(async () => ({ ok: true })),
  sendPasswordResetConfirmationEmail: vi.fn(async () => ({ ok: true })),
}));

import { createSignupOtp } from "@/lib/server/otp";

function resetOtpMemory() {
  delete (globalThis as { __cpmisOtp?: unknown }).__cpmisOtp;
}

beforeEach(() => {
  resetOtpMemory();
  createIndex.mockClear();
  insertOne.mockClear();
  process.env.OTP_EMAIL_PROVIDER = "smtp";
  process.env.OTP_DEMO_FALLBACK = "false";
  process.env.SMTP_HOST = "smtp.example.com";
  process.env.SMTP_PORT = "465";
  process.env.SMTP_USER = "u";
  process.env.SMTP_PASS = "p";
  process.env.SMTP_FROM = "noreply@example.com";
});

afterEach(() => {
  resetOtpMemory();
  delete process.env.OTP_EMAIL_PROVIDER;
  delete process.env.OTP_DEMO_FALLBACK;
  delete process.env.SMTP_HOST;
  delete process.env.SMTP_PORT;
  delete process.env.SMTP_USER;
  delete process.env.SMTP_PASS;
  delete process.env.SMTP_FROM;
});

describe("signup OTP durable storage", () => {
  it("creates TTL and lookup indexes when using Mongo", async () => {
    const created = await createSignupOtp({
      portal: "project_manager",
      firstName: "A",
      lastName: "B",
      phone: "+250700000001",
      email: "a@example.com",
      passwordHash: "hash",
    });
    expect(created.ok).toBe(true);
    expect(createIndex).toHaveBeenCalledWith({ expiresAt: 1 }, { expireAfterSeconds: 0 });
    expect(createIndex).toHaveBeenCalledWith({ portal: 1, email: 1, consumedAt: 1 });
  });

  it("stores challenge in Mongo before reporting success", async () => {
    const created = await createSignupOtp({
      portal: "project_manager",
      firstName: "A",
      lastName: "B",
      phone: "+250700000002",
      email: "b@example.com",
      passwordHash: "hash",
    });
    expect(created.ok).toBe(true);
    expect(insertOne).toHaveBeenCalledTimes(1);
    const doc = (insertOne.mock.calls as any[][])[0]?.[0] as any;
    expect(doc.portal).toBe("project_manager");
    expect(doc.email).toBe("b@example.com");
    expect(doc.expiresAt).toBeTruthy();
    expect(new Date(doc.expiresAt).getTime()).toBeGreaterThan(Date.now());
  });
});
