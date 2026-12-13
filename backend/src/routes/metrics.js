import { Router } from "express";
import { config } from "../config.js";
import { verifyInternalServiceKey } from "../lib/internalServiceClient.js";
import { metricsRegistry } from "../lib/metrics.js";

const METRICS_HEADER = "x-internal-service-key";

/**
 * Prometheus metrics are private. Scrapes must present the shared internal
 * service key; if no key is configured the endpoint fails closed rather than
 * exposing application metrics unauthenticated.
 */
export function metricsAuthorization(req) {
  if (!config.internalService.key) {
    return { ok: false, status: 503, error: "metrics-auth-not-configured" };
  }
  const provided = req.get(METRICS_HEADER);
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
