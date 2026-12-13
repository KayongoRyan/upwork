"""Prometheus metrics for the internal service and background worker (Phase 5.2.1).

Label values are intentionally bounded: HTTP method, normalized route template,
status class, known job type, job outcome, and heartbeat result. IDs, emails,
raw request paths, tokens, and secrets must never be used as label values.
"""

from __future__ import annotations

from typing import Any

from prometheus_client import (
    CONTENT_TYPE_LATEST,
    CollectorRegistry,
    Counter,
    Histogram,
    generate_latest,
    start_http_server,
)

REGISTRY = CollectorRegistry()

HTTP_METHODS = frozenset({"GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"})
OTHER_METHOD = "OTHER"
UNMATCHED_ROUTE = "unmatched"
UNKNOWN_JOB_TYPE = "other"

KNOWN_JOB_TYPES = frozenset(
    {
        "internal.echo",
        "analytics.predictive",
        "analytics.project",
        "report.monthly-progress",
        "report.project-workbook",
        "boq.parse",
    }
)

OUTCOME_COMPLETED = "completed"
OUTCOME_FAILED = "failed"
OUTCOME_RETRIED = "retried"
WORKER_OUTCOMES = frozenset({OUTCOME_COMPLETED, OUTCOME_FAILED, OUTCOME_RETRIED})

HEARTBEAT_SUCCESS = "success"
HEARTBEAT_FAILURE = "failure"

DURATION_BUCKETS = (0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0)

HTTP_REQUESTS_TOTAL = Counter(
    "cpmis_internal_http_requests_total",
    "Total HTTP requests handled by the FastAPI internal service.",
    ["method", "route", "status_class"],
    registry=REGISTRY,
)

HTTP_REQUEST_DURATION_SECONDS = Histogram(
    "cpmis_internal_http_request_duration_seconds",
    "HTTP request duration in seconds for the FastAPI internal service.",
    ["method", "route", "status_class"],
    buckets=DURATION_BUCKETS,
    registry=REGISTRY,
)

WORKER_JOBS_TOTAL = Counter(
    "cpmis_worker_jobs_total",
    "Total jobs processed by the background worker, by outcome.",
    ["outcome", "job_type"],
    registry=REGISTRY,
)

WORKER_JOB_DURATION_SECONDS = Histogram(
    "cpmis_worker_job_duration_seconds",
    "Background job execution duration in seconds, by outcome.",
    ["outcome", "job_type"],
    buckets=DURATION_BUCKETS,
    registry=REGISTRY,
)

WORKER_HEARTBEATS_TOTAL = Counter(
    "cpmis_worker_heartbeats_total",
    "Coordinator heartbeat attempts made by the background worker.",
    ["result"],
    registry=REGISTRY,
)


def normalize_method(value: str | None) -> str:
    method = (value or "").upper()
    return method if method in HTTP_METHODS else OTHER_METHOD


def normalize_route(value: str | None) -> str:
    """Return a bounded route template label, never a raw request path."""
    if not isinstance(value, str):
        return UNMATCHED_ROUTE
    raw = value.strip()
    # Route templates never contain query strings/fragments; reject suspicious raw paths.
    if not raw or not raw.startswith("/") or len(raw) > 200:
        return UNMATCHED_ROUTE
    if "?" in raw or "#" in raw:
        return UNMATCHED_ROUTE
    return raw


def route_template(scope: Any) -> str:
    """Return only the matched route template from an ASGI scope.

    Unmatched requests (for example 404s) must collapse to ``unmatched`` rather
    than falling back to the raw request path, which would create unbounded
    label values.
    """
    if not isinstance(scope, dict):
        return UNMATCHED_ROUTE
    route = scope.get("route")
    template = getattr(route, "path_format", None) or getattr(route, "path", None)
    if not isinstance(template, str) or not template:
        return UNMATCHED_ROUTE
    root = scope.get("root_path") or ""
    return normalize_route(f"{root}{template}")


def status_class(status: int | None) -> str:
    try:
        family = int(status) // 100  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return "unknown"
    return f"{family}xx" if 1 <= family <= 5 else "unknown"


def normalize_job_type(value: str | None) -> str:
    return value if isinstance(value, str) and value in KNOWN_JOB_TYPES else UNKNOWN_JOB_TYPE


def observe_http_request(
    *,
    method: str | None,
    route: str | None,
    status: int | None,
    duration_seconds: float,
) -> None:
    labels = {
        "method": normalize_method(method),
        "route": normalize_route(route),
        "status_class": status_class(status),
    }
    HTTP_REQUESTS_TOTAL.labels(**labels).inc()
    HTTP_REQUEST_DURATION_SECONDS.labels(**labels).observe(max(0.0, float(duration_seconds)))


def record_worker_job(*, job_type: str | None, outcome: str, duration_seconds: float) -> None:
    outcome_value = outcome if outcome in WORKER_OUTCOMES else OUTCOME_FAILED
    labels = {
        "outcome": outcome_value,
        "job_type": normalize_job_type(job_type),
    }
    WORKER_JOBS_TOTAL.labels(**labels).inc()
    WORKER_JOB_DURATION_SECONDS.labels(**labels).observe(max(0.0, float(duration_seconds)))


def record_worker_heartbeat(*, success: bool) -> None:
    WORKER_HEARTBEATS_TOTAL.labels(result=HEARTBEAT_SUCCESS if success else HEARTBEAT_FAILURE).inc()


def metrics_payload() -> bytes:
    return generate_latest(REGISTRY)


def metrics_content_type() -> str:
    return CONTENT_TYPE_LATEST


def start_metrics_server(host: str, port: int) -> bool:
    """Start a private scrape endpoint in a daemon thread.

    Returns False when the server cannot bind (for example a port conflict) so
    the worker can log a warning without failing job processing.
    """
    try:
        start_http_server(port, addr=host, registry=REGISTRY)
        return True
    except OSError:
        return False
