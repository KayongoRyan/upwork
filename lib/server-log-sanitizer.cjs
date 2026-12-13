"use strict";

// Keep these redaction rules aligned with backend/src/lib/logger.ts.
const REDACTED = "[REDACTED]";
const SENSITIVE_FREEFORM =
  /(\b(?:password|passwd|pwd|otp|token|secret|api[-_]?key|authorization|cookie|session|access[-_]?token|refresh[-_]?token|client[-_]?secret|credential|email|phone|mobile|reset[-_]?code|verification[-_]?code|one[-_]?time[-_]?code)\b(?:["'])?\s*[:=]\s*)["']?(.+?)["']?(?=\s*(?:[,;}\]\n]|$))/gi;
const QUERY_URL = /(?<![A-Za-z0-9_:/])(?:https?:\/\/|\/)[^\s'"<>]*[?#][^\s'"<>]*/g;

function sanitizeUrl(value) {
  const text = String(value ?? "");
  try {
    const url = new URL(text, "http://local.invalid");
    return /^https?:\/\//i.test(text) ? `${url.origin}${url.pathname}` : url.pathname;
  } catch {
    return text.split("?")[0].split("#")[0];
  }
}

function sanitizeText(value) {
  let text = String(value ?? "");
  if (/mongodb(\+srv)?:\/\//i.test(text)) {
    text = text.replace(/\/\/([^@/\s]+)@/g, "//[REDACTED]@");
    text = text.replace(/(mongodb(?:\+srv)?:\/\/[^\s?#]*)[?#][^\s]*/gi, "$1");
  }
  text = text.replace(QUERY_URL, (match) => sanitizeUrl(match));
  return text.replace(SENSITIVE_FREEFORM, (_m, key) => `${key}${REDACTED}`);
}

function sanitizeStack(value) {
  if (!value) return undefined;
  const out = sanitizeText(value);
  return out.length > 8192 ? `${out.slice(0, 8192)}…` : out;
}

/**
 * Build the frontend error logger. Development keeps a sanitized stack (capped at
 * 8 KB); production omits stacks entirely.
 */
function createLogError({ dev = false, sink = console } = {}) {
  return function logError(label, error, extra) {
    const payload = {
      ...(extra ?? {}),
      message: sanitizeText(error?.message ?? error),
    };
    if (dev && error?.stack) payload.stack = sanitizeStack(error.stack);
    sink.error(label, payload);
  };
}

module.exports = { REDACTED, sanitizeUrl, sanitizeText, sanitizeStack, createLogError };
