import { afterEach, describe, expect, it, vi } from "vitest";

const ORIGINAL_ENV = { ...process.env };

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
  vi.resetModules();
});

describe("storage deployment guard (Finding 4)", () => {
  it("allows local storage outside Vercel", async () => {
    delete process.env.VERCEL;
    process.env.STORAGE_DRIVER = "local";
    const storage = await import("@/lib/server/storage");
    expect(storage.storageKeyForDocument("p1", "d1", "a.pdf")).toContain("documents/p1/d1/");
  });

  it("rejects local durable storage on Vercel by default", async () => {
    process.env.VERCEL = "1";
    process.env.STORAGE_DRIVER = "local";
    delete process.env.CPMIS_ALLOW_VERCEL_LOCAL_STORAGE;
    const storage = await import("@/lib/server/storage");
    await expect(storage.putObject({ key: "documents/p/d/a.txt", body: Buffer.from("x"), contentType: "text/plain", fileName: "a.txt" }))
      .rejects.toThrow(/not durable on Vercel/i);
  });

  it("rejects unsupported storage drivers", async () => {
    delete process.env.VERCEL;
    process.env.STORAGE_DRIVER = "s3";
    const storage = await import("@/lib/server/storage");
    await expect(storage.getObject("documents/p/d/a.txt")).rejects.toThrow(/Unsupported STORAGE_DRIVER/i);
  });
});
