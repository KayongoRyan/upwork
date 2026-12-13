import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createShutdown, registerProcessHandlers } from "../../backend/src/lib/lifecycle.js";
import { logger } from "../../backend/src/lib/logger";

function fakeLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
}

function fakeServer(options: { close?: (cb: () => void) => void } = {}) {
  return { close: vi.fn(options.close ?? ((cb: () => void) => cb())) };
}

describe("Express controlled shutdown", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("closes the server, closes the database, and exits zero on SIGTERM", async () => {
    const log = fakeLogger();
    const server = fakeServer();
    const closeDb = vi.fn().mockResolvedValue(undefined);
    const exit = vi.fn();
    const shutdown = createShutdown({ server, closeDb, logger: log, exit, timeoutMs: 10_000 });

    await shutdown("SIGTERM", 0);

    expect(server.close).toHaveBeenCalledOnce();
    expect(closeDb).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(0);
    expect(log.info).toHaveBeenCalledWith("server.shutdown.start", { signal: "SIGTERM", exitCode: 0 });
    expect(log.info).toHaveBeenCalledWith("server.shutdown.complete", { signal: "SIGTERM", exitCode: 0 });
  });

  it("is idempotent when multiple signals arrive", async () => {
    const server = fakeServer();
    const closeDb = vi.fn().mockResolvedValue(undefined);
    const exit = vi.fn();
    const shutdown = createShutdown({ server, closeDb, logger: fakeLogger(), exit });

    await shutdown("SIGTERM", 0);
    await shutdown("SIGINT", 0);

    expect(server.close).toHaveBeenCalledOnce();
    expect(closeDb).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledOnce();
  });

  it("exits non-zero when closing the database fails", async () => {
    const log = fakeLogger();
    const server = fakeServer();
    const closeDb = vi.fn().mockRejectedValue(new Error("close failed"));
    const exit = vi.fn();
    const shutdown = createShutdown({ server, closeDb, logger: log, exit });

    await shutdown("SIGTERM", 0);

    expect(exit).toHaveBeenCalledWith(1);
    expect(log.error).toHaveBeenCalledWith("server.shutdown.error", expect.any(Error), {
      signal: "SIGTERM",
      exitCode: 1,
    });
  });

  it("forces a non-zero exit when shutdown hangs", async () => {
    vi.useFakeTimers();
    const log = fakeLogger();
    const server = { close: vi.fn() };
    const exit = vi.fn();
    const shutdown = createShutdown({
      server,
      closeDb: vi.fn(),
      logger: log,
      exit,
      timeoutMs: 10_000,
    });

    await shutdown("SIGTERM", 0);
    expect(exit).not.toHaveBeenCalled();

    vi.advanceTimersByTime(10_000);

    expect(exit).toHaveBeenCalledWith(1);
    expect(log.error).toHaveBeenCalledWith("server.shutdown.timeout", undefined, {
      signal: "SIGTERM",
      exitCode: 0,
    });
  });
});

describe("Express fatal process handlers", () => {
  it("logs uncaughtException and requests a non-zero shutdown", () => {
    const proc = new EventEmitter();
    const log = fakeLogger();
    const shutdown = vi.fn();
    registerProcessHandlers({ shutdown, logger: log, proc });

    const error = new Error("boom");
    proc.emit("uncaughtException", error);

    expect(log.error).toHaveBeenCalledWith("process.uncaught_exception", error);
    expect(shutdown).toHaveBeenCalledWith("uncaughtException", 1);
  });

  it("logs unhandledRejection and requests a non-zero shutdown", () => {
    const proc = new EventEmitter();
    const log = fakeLogger();
    const shutdown = vi.fn();
    registerProcessHandlers({ shutdown, logger: log, proc });

    const reason = new Error("async boom");
    proc.emit("unhandledRejection", reason);

    expect(log.error).toHaveBeenCalledWith("process.unhandled_rejection", reason);
    expect(shutdown).toHaveBeenCalledWith("unhandledRejection", 1);
  });

  it("shuts down cleanly on SIGINT and SIGTERM", () => {
    const proc = new EventEmitter();
    const shutdown = vi.fn();
    registerProcessHandlers({ shutdown, logger: fakeLogger(), proc });

    proc.emit("SIGINT");
    proc.emit("SIGTERM");

    expect(shutdown).toHaveBeenNthCalledWith(1, "SIGINT", 0);
    expect(shutdown).toHaveBeenNthCalledWith(2, "SIGTERM", 0);
  });

  it("redacts MongoDB connection strings from fatal error logs", () => {
    const proc = new EventEmitter();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const shutdown = vi.fn();
    registerProcessHandlers({ shutdown, logger, proc });
    const error = new Error(
      "connection failed for mongodb://admin:supersecret@mongo:27017/db?authSource=admin password=hunter2",
    );
    error.stack = [
      "Error: connection failed for mongodb://admin:supersecret@mongo:27017/db?authSource=admin",
      "    at connect (https://app.example.com/callback?code=xyz&state=1:10:5)",
    ].join("\n");

    proc.emit("uncaughtException", error);

    expect(shutdown).toHaveBeenCalledWith("uncaughtException", 1);
    const dumped = errorSpy.mock.calls.map((call) => JSON.stringify(call)).join("\n");
    expect(dumped).not.toContain("supersecret");
    expect(dumped).not.toContain("admin:supersecret");
    expect(dumped).not.toContain("authSource");
    expect(dumped).not.toContain("hunter2");
    expect(dumped).not.toContain("code=xyz");
    expect(dumped).toContain("[REDACTED]");
    errorSpy.mockRestore();
  });
});
