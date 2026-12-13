import { Router } from "express";
import { config } from "../config.js";
import { verifyInternalServiceKey } from "../lib/internalServiceClient.js";
import { metricsRegistry } from "../lib/metrics.js";

const METRICS_HEADER = "x-internal-service-key";

function readMetricsCredential(req) {
  const headerKey = req.get(METRICS_HEADER);
  if (typeof headerKey === "string" && headerKey.trim()) return headerKey.trim();

  const auth = req.get("authorization");
  if (typeof auth === "string") {
    const match = auth.match(/^Bearer\s+(.+)$/i);
    if (match && match[1].trim()) return match[1].trim();
  }
  return "";
}

/**
 * Prometheus metrics are private. Scrapes must present the shared internal
 * service key (X-Internal-Service-Key or Authorization: Bearer). If no key is
 * configured the endpoint fails closed rather than exposing metrics unauthenticated.
 */
export function metricsAuthorization(req) {
  // Fail closed unless INTERNAL_SERVICE_KEY is explicitly configured.
  // (A development fallback may exist for other internal-service calls, but
  // Prometheus scrape auth must not silently rely on an absent env var.)
  if (!config.internalService.keyConfigured || !config.internalService.key) {
    return { ok: false, status: 503, error: "metrics-auth-not-configured" };
  }
  const provided = readMetricsCredential(req);
  if (!provided || !verifyInternalServiceKey(provided)) {
    return { ok: false, status: 401, error: "unauthorized" };
  }
  return { ok: true };
}

export function createMetricsRouter({ registry = metricsRegistry, authorize = metricsAuthorization } = {}) {
  const router = Router();

  router.get("/metrics", async (req, res) => {
    const auth = authorize(req);
    if (!auth.ok) {
      return res.status(auth.status).json({ ok: false, error: auth.error, requestId: req.requestId });
    }
    res.setHeader("Content-Type", registry.contentType);
    res.send(await registry.metrics());
  });

  return router;
}

export const metricsRouter = createMetricsRouter();
