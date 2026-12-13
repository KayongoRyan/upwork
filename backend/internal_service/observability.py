from __future__ import annotations

import json
import logging
import re
import sys
from datetime import datetime, timezone
from typing import Any
from uuid import uuid4

from . import config

REDACTED = "[REDACTED]"
REQUEST_ID_MAX = 128
REQUEST_ID_SAFE = re.compile(r"^[A-Za-z0-9._:-]+$")
SENSITIVE_KEY = re.compile(
    r"(^|_)(password|passwd|pwd|otp|code|token|secret|api[-_]?key|authorization|cookie|set-cookie|session|csrf|access[-_]?token|refresh[-_]?token|client[-_]?secret|database[-_]?url|mongo(?:db)?[-_]?uri|connection[-_]?string|credential|credentials|email|phone|phone[-_]?number|mobile|reset[-_]?code|verification[-_]?code|one[-_]?time[-_]?code)$",
    re.IGNORECASE,
)
SENSITIVE_QUERY_KEY = re.compile(r"token|key|secret|password|otp|code|signature|auth|session|cookie|credential|email|phone|mobile|reset|verification", re.IGNORECASE)
SENSITIVE_FREEFORM = re.compile(
    r"['\"]?(?<![A-Za-z0-9_])"
    r"(?P<key>(?:password|passwd|pwd|otp|token|secret|api[-_]?key|authorization|cookie|set-cookie|session|csrf|access[-_]?token|refresh[-_]?token|client[-_]?secret|credential|email|phone|phone[-_]?number|mobile|reset[-_]?code|verification[-_]?code|one[-_]?time[-_]?code))"
    r"(?:['\"])?\s*[:=]\s*['\"]?(?:.*?)(?:['\"])?(?=\s*(?:[,;}\]\n]|$))",
    re.IGNORECASE,
)
# URLs/paths inside freeform text (third-party errors, formatted args) may carry
# credentials or PII in query strings/fragments. Default-safe: keep the base only.
QUERY_URL = re.compile(r"(?:https?://|/)[^\s'\"<>]*[?#][^\s'\"<>]*")
MAX_LOG_MESSAGE = 4096


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def normalize_request_id(value: str | None) -> str | None:
    if not isinstance(value, str):
        return None
    trimmed = value.strip()
    if not trimmed or len(trimmed) > REQUEST_ID_MAX:
        return None
    if not REQUEST_ID_SAFE.match(trimmed):
        return None
    return trimmed


def new_request_id() -> str:
    return str(uuid4())


def sanitize_mongo_uri(value: str) -> str:
    try:
        # Avoid importing urllib for edge cases; simple credential scrub is enough.
        return re.sub(r"//([^@/\s]+)@", f"//{REDACTED}@", value)
    except Exception:
        return "[invalid-mongo-uri]"


def sanitize_url_path(value: str) -> str:
    # Default-safe: drop query string and fragment to avoid leaking secrets/PII.
    raw = value or "/"
    return raw.split("?", 1)[0].split("#", 1)[0]


def sanitize_freeform_text(value: str) -> str:
    text = value or ""
    if "mongodb" in text.lower():
        text = sanitize_mongo_uri(text)
    text = QUERY_URL.sub(lambda m: sanitize_url_path(m.group(0)), text)
    return SENSITIVE_FREEFORM.sub(lambda m: f"{m.group('key')}={REDACTED}", text)


def sanitize_log_message(value: Any, limit: int = MAX_LOG_MESSAGE) -> str:
    """Redact secrets/PII from a fully formatted log message (including %-args)."""
    if value is None:
        return ""
    text = value if isinstance(value, str) else str(value)
    text = sanitize_freeform_text(text)
    return text if len(text) <= limit else text[:limit] + "…"


def redact_value(value: Any, key_hint: str = "", depth: int = 0) -> Any:
    if value is None:
        return None
    if key_hint and SENSITIVE_KEY.search(key_hint):
        return REDACTED
    if isinstance(value, str):
        if "mongodb" in value.lower() and re.search(r"//[^@/\s]+@", value):
            return sanitize_mongo_uri(value)
        if key_hint and re.search(r"url|path", key_hint, re.IGNORECASE) and ("?" in value or "#" in value):
            return sanitize_url_path(value)
        out = sanitize_freeform_text(value)
        return out if len(out) <= 2048 else out[:2048] + "…"
    if isinstance(value, (int, float, bool)):
        return value
    if isinstance(value, dict):
        if depth >= 6:
            return "[Truncated]"
        return {str(k): redact_value(v, str(k), depth + 1) for k, v in list(value.items())[:100]}
    if isinstance(value, (list, tuple)):
        if depth >= 6:
            return "[Truncated]"
        return [redact_value(v, "", depth + 1) for v in list(value)[:50]]
    return str(value)


_PROMOTED_FIELDS = ("requestId", "jobId", "workerId", "durationMs", "jobType", "attempt", "fencingToken", "status")

_RESERVED_RECORD_ATTRS = frozenset({
    "name", "msg", "args", "levelname", "levelno", "pathname", "filename", "module",
    "exc_info", "exc_text", "stack_info", "lineno", "funcName", "created", "msecs",
    "relativeCreated", "thread", "threadName", "processName", "process", "message",
    "asctime", "taskName", "event", "service", "meta", *_PROMOTED_FIELDS,
})


class JsonFormatter(logging.Formatter):
    @staticmethod
    def _extra_meta(record: logging.LogRecord) -> dict[str, Any]:
        """Collect third-party/extra record attributes so they can be redacted."""
        return {
            key: value
            for key, value in record.__dict__.items()
            if key not in _RESERVED_RECORD_ATTRS
        }

    def format(self, record: logging.LogRecord) -> str:
        entry: dict[str, Any] = {
            "ts": utc_now_iso(),
            "level": record.levelname.lower(),
            "service": getattr(record, "service", config.SERVICE_NAME),
            "env": config.NODE_ENV,
            "event": getattr(record, "event", record.name),
        }
        # common correlation fields
        for key in _PROMOTED_FIELDS:
            val = getattr(record, key, None)
            if val is not None:
                entry[key] = val
        # record.getMessage() applies %-formatting, so sanitize the final message
        # (this covers both our logs and third-party formatted log messages).
        try:
            raw_message = record.getMessage()
        except Exception:
            # Never let a malformed third-party log record crash the handler.
            raw_message = f"{record.msg} {record.args}"
        message = sanitize_log_message(raw_message)
        if message and message != entry["event"]:
            entry["message"] = message
        meta: dict[str, Any] = {}
        record_meta = getattr(record, "meta", None)
        if isinstance(record_meta, dict) and record_meta:
            meta.update(redact_value(record_meta))
        for key, value in self._extra_meta(record).items():
            meta.setdefault(key, redact_value(value, key))
        if meta:
            entry["meta"] = meta
        stack_info = getattr(record, "stack_info", None)
        if stack_info:
            entry["stack"] = sanitize_log_message(stack_info)
        if record.exc_info:
            exc_type = record.exc_info[0].__name__ if record.exc_info[0] else "Exception"
            exc_msg = str(record.exc_info[1]) if record.exc_info[1] is not None else ""
            entry["error"] = {
                "type": exc_type,
                "message": sanitize_log_message(str(redact_value(exc_msg, "message"))),
            }
            if not config.IS_PRODUCTION:
                stack = self.formatException(record.exc_info)
                entry["error"]["stack"] = sanitize_log_message(str(redact_value(stack, "stack")))
        return json.dumps(entry, ensure_ascii=False, default=str)


def _close_handlers(logger: logging.Logger) -> None:
    for existing in list(logger.handlers):
        try:
            existing.close()
        except Exception:
            pass
    logger.handlers = []


def configure_json_logging(service_name: str | None = None) -> None:
    root = logging.getLogger()
    handler = logging.StreamHandler(sys.stdout)
    handler.setFormatter(JsonFormatter())
    _close_handlers(root)
    root.addHandler(handler)
    root.setLevel(logging.DEBUG if not config.IS_PRODUCTION else logging.INFO)

    # Third-party libraries sometimes install their own handlers/formatters before or
    # during startup, which would bypass the JSON redaction formatter. Normalize any
    # handlers that already exist so all records flow through JsonFormatter.
    # Uvicorn access lines include client IPs and raw query strings; our request
    # middleware emits structured route-template logs instead. Create the logger even
    # if uvicorn has not initialized yet so it can never emit unsanitized access lines.
    access_logger = logging.getLogger("uvicorn.access")
    access_logger.handlers = []
    access_logger.propagate = False
    access_logger.disabled = True
    for name, candidate in list(logging.Logger.manager.loggerDict.items()):
        if not isinstance(candidate, logging.Logger):
            continue
        if candidate is access_logger:
            continue
        if candidate.handlers:
            _close_handlers(candidate)
            candidate.propagate = True
    if service_name:
        # store for formatters that read config.SERVICE_NAME at import time; config is static but this keeps intent clear.
        pass


def log_event(logger: logging.Logger, level: int, event: str, **fields: Any) -> None:
    # reserved LogRecord attributes that must not be passed via `extra`
    reserved = {
        "name", "msg", "args", "levelname", "levelno", "pathname", "filename", "module",
        "exc_info", "exc_text", "stack_info", "lineno", "funcName", "created", "msecs",
        "relativeCreated", "thread", "threadName", "processName", "process", "message",
    }
    extra: dict[str, Any] = {"event": event}
    meta: dict[str, Any] = {}
    for k, v in fields.items():
        if v is None:
            continue
        if k in ("requestId", "jobId", "workerId", "durationMs", "jobType", "attempt", "fencingToken", "status", "service"):
            extra[k] = v
        elif k in reserved:
            meta[f"_{k}"] = v
        else:
            meta[k] = v
    if meta:
        extra["meta"] = meta
    logger.log(level, event, extra=extra)
