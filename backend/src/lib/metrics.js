import client from "prom-client";

/**
 * Application metrics for the Express API (Phase 5.2.1).
 *
 * Label values are deliberately bounded: HTTP method, normalized route template
 * (never the raw request path), and status class. Request IDs, user IDs, job IDs,
 * emails, tokens, and secrets must never become label values.
 */
export const UNMATCHED_ROUTE = "unmatched";
export const OTHER_METHOD = "OTHER";
const HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
const DURATION_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

export function normalizeMethod(method) {
  const value = typeof method === "string" ? method.toUpperCase() : "";
  return HTTP_METHODS.has(value) ? value : OTHER_METHOD;
}

/**
 * Derive a bounded route label from an Express request. Only the registered
 * route template is used; unmatched requests collapse to a constant instead of
 * leaking the raw path.
 */
export function normalizeRoute(req) {
  const raw = req?.route?.path;
  if (typeof raw !== "string" || raw.length === 0) return UNMATCHED_ROUTE;
  const base = typeof req?.baseUrl === "string" ? req.baseUrl : "";
  const route = `${base}${raw}`;
  if (!route.startsWith("/")) return UNMATCHED_ROUTE;
  // Route templates never contain query strings/fragments, but strip defensively.
  return route.split("?")[0].split("#")[0];
}

export function statusClass(status) {
  const code = Number(status);
  const family = Math.floor(code / 100);
  return family >= 1 && family <= 5 ? `${family}xx` : "unknown";
}

/**
 * Build an isolated metrics registry plus middleware. Tests instantiate this with
 * a fresh registry; production uses the shared singleton below.
 */
export function createMetrics(registry = new client.Registry()) {
  const httpRequestsTotal = new client.Counter({
    name: "cpmis_api_http_requests_total",
    help: "Total HTTP requests handled by the Express API.",
    labelNames: ["method", "route", "status_class"],
    registers: [registry],
  });

  const httpRequestDurationSeconds = new client.Histogram({
    name: "cpmis_api_http_request_duration_seconds",
    help: "HTTP request duration in seconds for the Express API.",
    labelNames: ["method", "route", "status_class"],
    buckets: DURATION_BUCKETS,
    registers: [registry],
  });

  function observeHttpRequest({ method, route, status, durationSeconds }) {
    const labels = {
      method: normalizeMethod(method),
      route: typeof route === "string" && route ? route : UNMATCHED_ROUTE,
      status_class: statusClass(status),
    };
    httpRequestsTotal.inc(labels);
    httpRequestDurationSeconds.observe(labels, Math.max(0, Number(durationSeconds) || 0));
  }

  function metricsMiddleware(req, res, next) {
    const startedAt = process.hrtime.bigint();
    res.on("finish", () => {
      const durationSeconds = Number(process.hrtime.bigint() - startedAt) / 1e9;
      observeHttpRequest({
        method: req.method,
        route: normalizeRoute(req),
        status: res.statusCode,
        durationSeconds,
      });
    });
    next();
  }

  return {
    registry,
    httpRequestsTotal,
    httpRequestDurationSeconds,
    observeHttpRequest,
    metricsMiddleware,
  };
}

export const metrics = createMetrics();
export const metricsRegistry = metrics.registry;
export const metricsMiddleware = metrics.metricsMiddleware;
