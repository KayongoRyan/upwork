import { randomUUID } from "node:crypto";
import { logger, sanitizeUrl } from "../lib/logger.ts";

const REQUEST_ID_MAX = 128;
const REQUEST_ID_SAFE = /^[A-Za-z0-9._:-]+$/;

export function normalizeRequestId(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > REQUEST_ID_MAX) return null;
  if (!REQUEST_ID_SAFE.test(trimmed)) return null;
  return trimmed;
}

export function sanitizeRequestPath(value) {
  const raw = typeof value === "string" && value ? value : "/";
  return sanitizeUrl(raw);
}

function requestRouteTemplate(req) {
  const routePath = req?.route?.path;
  if (typeof routePath === "string" && routePath.length > 0) {
    const base = typeof req.baseUrl === "string" ? req.baseUrl : "";
    return sanitizeRequestPath(`${base}${routePath}` || "/");
  }
  // Fallback: path only (no query string), never raw originalUrl query.
  const pathOnly = typeof req?.path === "string" && req.path ? req.path : sanitizeRequestPath(req?.originalUrl || req?.url || "/");
  return sanitizeRequestPath(pathOnly);
}

/** Attach a request id and emit a structured access log line on completion. */
export function requestContext(req, res, next) {
  const requestId = normalizeRequestId(req.get("x-request-id")) || randomUUID();

  req.requestId = requestId;
  res.setHeader("X-Request-Id", requestId);

  const started = Date.now();
  let logged = false;
  const log = (event) => {
    if (logged) return;
    logged = true;
    logger.info("http.request", {
      event,
      requestId,
      method: req.method,
      path: requestRouteTemplate(req),
      status: res.statusCode,
      durationMs: Date.now() - started,
    });
  };

  res.on("finish", () => log("finish"));
  res.on("close", () => log("close"));
  next();
}
