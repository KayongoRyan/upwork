import fs from "node:fs";
import path from "node:path";

/**
 * Persist the last backup result (redacted by the caller) and optionally notify a
 * webhook. Reporting must never throw: a failed webhook is a logged failure, not a
 * reason to crash or silently skip the local result file.
 *
 * @param {unknown} result
 * @param {{
 *   outBase: string,
 *   reportWebhook?: string,
 *   dryRun?: boolean,
 *   fetchImpl?: (url: string, init?: { method?: string, headers?: Record<string, string>, body?: string }) => Promise<{ ok: boolean, status: number }>,
 *   log?: { error: (...args: never[]) => void },
 * }} [options]
 */
export async function reportBackupResult(
  result,
  { outBase, reportWebhook = "", dryRun = false, fetchImpl = globalThis.fetch, log = console } = {},
) {
  const payload = JSON.stringify(result);
  const reportFile = path.resolve(outBase, "backup-last-result.json");
  let written = false;
  try {
    if (!dryRun) {
      fs.mkdirSync(outBase, { recursive: true });
      fs.writeFileSync(reportFile, `${payload}\n`, "utf8");
      written = true;
    }
  } catch {
    written = false;
  }

  if (!reportWebhook) return { written, webhook: "skipped" };

  try {
    const res = await fetchImpl(reportWebhook, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: payload,
    });
    if (!res.ok) {
      log.error(`Backup report webhook failed: HTTP ${res.status}`);
      return { written, webhook: "failed" };
    }
    return { written, webhook: "delivered" };
  } catch (e) {
    log.error(`Backup report webhook failed: ${e instanceof Error ? e.message : String(e)}`);
    return { written, webhook: "failed" };
  }
}
