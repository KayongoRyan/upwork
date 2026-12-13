import { logger as defaultLogger } from "./logger.ts";

/** @typedef {{ info: (...args: never[]) => void, error: (...args: never[]) => void, warn: (...args: never[]) => void, debug: (...args: never[]) => void }} LoggerLike */

/**
 * Build the controlled shutdown routine used by the Express process.
 *
 * Fatal errors (uncaughtException/unhandledRejection) must log and exit non-zero;
 * normal signals must exit zero. Shutdown is idempotent, and a hung close forces
 * a non-zero exit after the timeout.
 *
 * @param {{
 *   server?: { close: (...args: never[]) => unknown },
 *   closeDb?: () => unknown,
 *   logger?: LoggerLike,
 *   exit?: (code: number) => void,
 *   timeoutMs?: number,
 * }} [options]
 */
export function createShutdown({
  server,
  closeDb,
  logger = defaultLogger,
  exit = (code) => process.exit(code),
  timeoutMs = 10_000,
} = {}) {
  let shuttingDown = false;

  return async function shutdown(signal = "signal", exitCode = 0) {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info("server.shutdown.start", { signal, exitCode });

    const force = setTimeout(() => {
      logger.error("server.shutdown.timeout", undefined, { signal, exitCode });
      exit(1);
    }, timeoutMs);
    force.unref?.();

    server.close(async () => {
      try {
        await closeDb();
        logger.info("server.shutdown.complete", { signal, exitCode });
        exit(exitCode);
      } catch (error) {
        logger.error("server.shutdown.error", error, { signal, exitCode: 1 });
        exit(1);
      }
    });
  };
}

/** Register signal and fatal-error handlers for the Express process.
 *
 * @param {{
 *   shutdown: (signal?: string, exitCode?: number) => void | Promise<void>,
 *   logger?: LoggerLike,
 *   proc?: unknown,
 * }} [options]
 */
export function registerProcessHandlers({ shutdown, logger = defaultLogger, proc = process } = {}) {
  proc.on("SIGINT", () => void shutdown("SIGINT", 0));
  proc.on("SIGTERM", () => void shutdown("SIGTERM", 0));
  proc.on("unhandledRejection", (reason) => {
    logger.error("process.unhandled_rejection", reason);
    void shutdown("unhandledRejection", 1);
  });
  proc.on("uncaughtException", (error) => {
    logger.error("process.uncaught_exception", error);
    void shutdown("uncaughtException", 1);
  });
}
