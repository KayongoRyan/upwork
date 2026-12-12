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
      path: sanitizeRequestPath(req.originalUrl || req.url),
      status: res.statusCode,
      durationMs: Date.now() - started,
      ip: req.ip,
      userAgent: req.get("user-agent")?.slice(0, 256),
    });
  };

  res.on("finish", () => log("finish"));
  res.on("close", () => log("close"));
  next();
}
