type LogLevel = "debug" | "info" | "warn" | "error";

type LogMeta = Record<string, unknown>;

const SERVICE_NAME = "cpmis-api";
const REDACTED = "[REDACTED]";
const SENSITIVE_KEY = /(^|_)(password|passwd|pwd|otp|code|token|secret|api[-_]?key|authorization|cookie|set-cookie|session|csrf|access[-_]?token|refresh[-_]?token|client[-_]?secret|database[-_]?url|mongo(?:db)?[-_]?uri|connection[-_]?string|credential|credentials|email|phone|phone[-_]?number|mobile|reset[-_]?code|verification[-_]?code|one[-_]?time[-_]?code)$/i;
const SENSITIVE_QUERY_KEY = /token|key|secret|password|otp|code|signature|auth|session|cookie|credential|email|phone|mobile|reset|verification/i;
// Quoted/multi-word values (e.g. `Authorization: Bearer <token>`) are redacted to the
// end of the line/section so a partial value can never be logged.
const SENSITIVE_FREEFORM = /(\b(?:password|passwd|pwd|otp|token|secret|api[-_]?key|authorization|cookie|session|access[-_]?token|refresh[-_]?token|client[-_]?secret|credential|email|phone|mobile|reset[-_]?code|verification[-_]?code|one[-_]?time[-_]?code)\b(?:["'])?\s*[:=]\s*)["']?(.+?)["']?(?=\s*(?:[,;}\]\n]|$))/gi;
// URLs/paths inside freeform text (stack traces, error messages) may carry
// credentials or PII in query strings/fragments. Default-safe: keep the base only.
// The lookbehind avoids mangling scheme/authority separators in URIs.
const QUERY_URL = /(?<![A-Za-z0-9_:/])(?:https?:\/\/|\/)[^\s'"<>]*[?#][^\s'"<>]*/g;
const MAX_STACK_LENGTH = 8192;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function sanitizeMongoUri(value: string): string {
  // Prefer deterministic redaction marker (avoid URL-encoding brackets).
  if (/mongodb(\+srv)?:\/\//i.test(value)) {
    return value.replace(/\/\/([^@/\s]+)@/g, "//[REDACTED]@");
  }
  try {
    const url = new URL(value);
    if (url.username || url.password) {
      url.username = "";
      url.password = "";
      return url.toString().replace("//@", "//[REDACTED]@");
    }
    return url.toString();
  } catch {
    return value.replace(/\/\/([^@/\s]+)@/g, "//[REDACTED]@");
  }
}

export function sanitizeUrl(value: string): string {
  // Default-safe: drop query string and fragment to avoid leaking secrets/PII in logs.
  try {
    const url = new URL(value, "http://local.invalid");
    const sanitized = url.pathname;
    return value.startsWith("http://") || value.startsWith("https://") ? `${url.origin}${sanitized}` : sanitized;
  } catch {
    return value.split("?")[0].split("#")[0];
  }
}

export function sanitizeFreeformText(value: string): string {
  let text = value;
  if (/mongodb(\+srv)?:\/\//i.test(text)) {
    text = sanitizeMongoUri(text);
    // Strip Mongo URI query strings/fragments (e.g. authSource) while keeping host/db.
    text = text.replace(/(mongodb(?:\+srv)?:\/\/[^\s?#]*)[?#][^\s]*/gi, "$1");
  }
  const withoutQuery = text.replace(QUERY_URL, (match) => sanitizeUrl(match));
  return withoutQuery.replace(SENSITIVE_FREEFORM, (_m, key) => `${key}${REDACTED}`);
}

export function sanitizeStack(value: string): string {
  const out = sanitizeFreeformText(value);
  return out.length > MAX_STACK_LENGTH ? `${out.slice(0, MAX_STACK_LENGTH)}…` : out;
}

export function redactValue(value: unknown, keyHint = "", depth = 0): unknown {
  if (value == null) return value;
  if (keyHint && SENSITIVE_KEY.test(keyHint)) return REDACTED;
  if (typeof value === "string") {
    let out = value;
    if (/mongodb(\+srv)?:\/\//i.test(out) && /\/\/[^@/\s]+@/.test(out)) {
      out = sanitizeMongoUri(out);
    }
    if (keyHint && /url|path/i.test(keyHint) && (out.includes("?") || out.includes("#"))) {
      out = sanitizeUrl(out);
    }
    out = sanitizeFreeformText(out);
    return out.length > 2048 ? `${out.slice(0, 2048)}…` : out;
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Error) return serializeError(value);
  if (depth >= 6) return "[Truncated]";
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => redactValue(item, "", depth + 1));
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactValue(v, k, depth + 1);
    }
    return out;
  }
  return String(value);
}

function serializeError(error: unknown) {
  if (error instanceof Error) {
    const e = error as unknown as Record<string, unknown>;
    const out: Record<string, unknown> = {
      name: error.name,
      message: redactValue(error.message, "message"),
      stack:
        process.env.NODE_ENV === "production"
          ? undefined
          : error.stack
            ? sanitizeStack(error.stack)
            : undefined,
    };
    if (typeof e.code === "string") out.code = e.code;
    if (typeof e.status === "number") out.status = e.status;
    if (typeof e.cause !== "undefined") out.cause = redactValue(e.cause, "cause", 1);
    return out;
  }
  if (isPlainObject(error)) return redactValue(error, "error", 0);
  return { message: String(error) };
}

function write(level: LogLevel, event: string, meta?: LogMeta) {
  const safeMeta = (meta ? redactValue(meta) : undefined) as LogMeta | undefined;
  const requestId = typeof safeMeta?.requestId === "string" ? safeMeta.requestId : undefined;
  const jobId = typeof safeMeta?.jobId === "string" ? safeMeta.jobId : undefined;
  const workerId = typeof safeMeta?.workerId === "string" ? safeMeta.workerId : undefined;
  const durationMs = typeof safeMeta?.durationMs === "number" ? safeMeta.durationMs : undefined;
  const entry: Record<string, unknown> = {
    ts: new Date().toISOString(),
    level,
    service: SERVICE_NAME,
    env: process.env.NODE_ENV ?? "development",
    event,
  };
  if (requestId) entry.requestId = requestId;
  if (jobId) entry.jobId = jobId;
  if (workerId) entry.workerId = workerId;
  if (durationMs !== undefined) entry.durationMs = durationMs;
  if (safeMeta && Object.keys(safeMeta).length > 0) entry.meta = safeMeta;
  const line = JSON.stringify(entry);
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}

export const logger = {
  debug(event: string, meta?: LogMeta) {
    if (process.env.NODE_ENV === "production") return;
    write("debug", event, meta);
  },
  info(event: string, meta?: LogMeta) {
    write("info", event, meta);
  },
  warn(event: string, meta?: LogMeta) {
    write("warn", event, meta);
  },
  error(event: string, error?: unknown, meta?: LogMeta) {
    write("error", event, {
      ...(meta ?? {}),
      ...(error !== undefined ? { error: serializeError(error) } : {}),
    });
  },
};
