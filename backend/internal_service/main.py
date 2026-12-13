from __future__ import annotations

import hmac
import logging
import time
from contextlib import asynccontextmanager
from typing import Any

from fastapi import Depends, FastAPI, Header, HTTPException, Request, Response, status
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from . import config
from .coordinator import WorkerCoordinator
from .db import mongo
from .jobs import JobStore
from .metrics import metrics_content_type, metrics_payload, observe_http_request, route_template
from .observability import configure_json_logging, log_event, new_request_id, normalize_request_id, sanitize_url_path

configure_json_logging(config.SERVICE_NAME)
logger = logging.getLogger("cpmis.internal.api")


class RegisterWorkerRequest(BaseModel):
    name: str = Field(min_length=1, max_length=200)
    capabilities: list[str] = Field(default_factory=list)
    metadata: dict[str, Any] = Field(default_factory=dict)
    workerId: str | None = Field(default=None, min_length=1, max_length=200)


class HeartbeatRequest(BaseModel):
    metadata: dict[str, Any] = Field(default_factory=dict)


class AcquireLockRequest(BaseModel):
    ownerWorkerId: str = Field(min_length=1)
    ttlSeconds: int | None = Field(default=None, ge=1, le=3600)


class ReleaseLockRequest(BaseModel):
    ownerWorkerId: str = Field(min_length=1)
    fencingToken: int | None = Field(default=None, ge=1)


class CreateJobRequest(BaseModel):
    type: str = Field(min_length=1, max_length=200)
    payload: dict[str, Any] = Field(default_factory=dict)
    priority: int = Field(default=5, ge=1, le=10)
    maxAttempts: int | None = Field(default=None, ge=1, le=20)
    retryDelaySeconds: int | None = Field(default=None, ge=1, le=3600)
    executionTimeoutSeconds: int | None = Field(default=None, ge=1, le=86400)
    idempotencyKey: str | None = Field(default=None, min_length=1, max_length=200)
    runAt: str | None = None
    metadata: dict[str, Any] = Field(default_factory=dict)


class ClaimJobRequest(BaseModel):
    workerId: str = Field(min_length=1, max_length=200)
    leaseSeconds: int | None = Field(default=None, ge=5, le=3600)


class ClaimNextJobRequest(BaseModel):
    workerId: str = Field(min_length=1, max_length=200)
    types: list[str] = Field(default_factory=list)
    leaseSeconds: int | None = Field(default=None, ge=5, le=3600)


class JobHeartbeatRequest(BaseModel):
    workerId: str = Field(min_length=1, max_length=200)
    leaseSeconds: int | None = Field(default=None, ge=5, le=3600)
    fencingToken: int = Field(ge=1)


class CompleteJobRequest(BaseModel):
    workerId: str = Field(min_length=1, max_length=200)
    result: dict[str, Any] = Field(default_factory=dict)
    fencingToken: int = Field(ge=1)


class FailJobRequest(BaseModel):
    workerId: str = Field(min_length=1, max_length=200)
    error: dict[str, Any] = Field(default_factory=dict)
    retryable: bool = True
    retryDelaySeconds: int | None = Field(default=None, ge=1, le=3600)
    fencingToken: int = Field(ge=1)


class CancelJobRequest(BaseModel):
    reason: str | None = Field(default=None, max_length=500)


coordinator: WorkerCoordinator | None = None
jobs: JobStore | None = None


def require_internal_key(x_internal_service_key: str | None = Header(default=None, alias="X-Internal-Service-Key")) -> None:
    expected = config.INTERNAL_SERVICE_KEY
    if not expected:
        # Dev convenience: allow when key not configured. Production should set key.
        return
    if not x_internal_service_key or not hmac.compare_digest(expected, x_internal_service_key):
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail={"ok": False, "error": "unauthorized"})


def _metrics_credential(
    x_internal_service_key: str | None,
    authorization: str | None,
) -> str | None:
    if isinstance(x_internal_service_key, str) and x_internal_service_key.strip():
        return x_internal_service_key.strip()
    if isinstance(authorization, str):
        scheme, _, token = authorization.partition(" ")
        if scheme.lower() == "bearer" and token.strip():
            return token.strip()
    return None


def require_metrics_key(
    x_internal_service_key: str | None = Header(default=None, alias="X-Internal-Service-Key"),
    authorization: str | None = Header(default=None, alias="Authorization"),
) -> None:
    """Metrics are private: fail closed if no key is configured, otherwise require it.

    Accepts the existing X-Internal-Service-Key header or an Authorization: Bearer
    token (used by Prometheus credentials_file). Constant-time comparison is used.
    """
    expected = config.INTERNAL_SERVICE_KEY
    if not expected:
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail={"ok": False, "error": "metrics-auth-not-configured"})
    provided = _metrics_credential(x_internal_service_key, authorization)
    if not provided or not hmac.compare_digest(expected, provided):
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail={"ok": False, "error": "unauthorized"})


def get_coordinator() -> WorkerCoordinator:
    if coordinator is None:
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail={"ok": False, "error": "coordination-not-ready"})
    return coordinator


def get_jobs() -> JobStore:
    if jobs is None:
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail={"ok": False, "error": "jobs-not-ready"})
    return jobs


@asynccontextmanager
async def lifespan(_app: FastAPI):
    global coordinator, jobs
    config.validate_runtime_config()
    db = await mongo.connect()
    coordinator = WorkerCoordinator(
        db,
        worker_ttl_seconds=config.WORKER_HEARTBEAT_TTL_SECONDS,
        lock_ttl_seconds=config.LOCK_TTL_SECONDS,
    )
    jobs = JobStore(
        db,
        default_max_attempts=config.JOB_DEFAULT_MAX_ATTEMPTS,
        default_retry_delay_seconds=config.JOB_DEFAULT_RETRY_DELAY_SECONDS,
        claim_lease_seconds=config.JOB_CLAIM_LEASE_SECONDS,
    )
    log_event(logger, logging.INFO, "internal.startup", db=config.MONGODB_DB)
    yield
    await mongo.close()
    log_event(logger, logging.INFO, "internal.shutdown")


app = FastAPI(
    title="CPMIS Internal Service",
    version=config.SERVICE_VERSION,
    docs_url="/docs",
    redoc_url="/redoc",
    lifespan=lifespan,
)


@app.exception_handler(HTTPException)
async def http_exception_handler(request: Request, exc: HTTPException):
    rid = getattr(request.state, "request_id", None)
    detail = exc.detail
    if isinstance(detail, dict):
        payload = {**detail, "requestId": detail.get("requestId") or rid}
    else:
        payload = {"ok": False, "error": detail, "requestId": rid}
    return JSONResponse(status_code=exc.status_code, content=payload, headers={"X-Request-Id": rid} if rid else None)


@app.exception_handler(RequestValidationError)
async def validation_exception_handler(request: Request, exc: RequestValidationError):
    rid = getattr(request.state, "request_id", None)
    return JSONResponse(
        status_code=422,
        content={"ok": False, "error": "validation-error", "requestId": rid},
        headers={"X-Request-Id": rid} if rid else None,
    )


@app.exception_handler(Exception)
async def unhandled_exception_handler(request: Request, exc: Exception):
    rid = getattr(request.state, "request_id", None)
    log_event(logger, logging.ERROR, "http.unhandled_error", requestId=rid, method=request.method, path=request_log_path(request), errorType=exc.__class__.__name__)
    return JSONResponse(
        status_code=500,
        content={"ok": False, "error": "internal-server-error", "requestId": rid},
        headers={"X-Request-Id": rid} if rid else None,
    )


@app.middleware("http")
async def request_context_middleware(request: Request, call_next):
    request_id = normalize_request_id(request.headers.get("x-request-id")) or new_request_id()
    request.state.request_id = request_id
    started = time.perf_counter()
    try:
        response = await call_next(request)
    except Exception:
        duration_seconds = time.perf_counter() - started
        duration_ms = round(duration_seconds * 1000, 2)
        observe_http_request(
            method=request.method,
            route=route_template(request.scope),
            status=status.HTTP_500_INTERNAL_SERVER_ERROR,
            duration_seconds=duration_seconds,
        )
        log_event(
            logger,
            logging.ERROR,
            "http.request.error",
            requestId=request_id,
            method=request.method,
            path=request_log_path(request),
            durationMs=duration_ms,
        )
        raise
    duration_seconds = time.perf_counter() - started
    duration_ms = round(duration_seconds * 1000, 2)
    observe_http_request(
        method=request.method,
        route=route_template(request.scope),
        status=response.status_code,
        duration_seconds=duration_seconds,
    )
    response.headers["X-Request-Id"] = request_id
    log_event(
        logger,
        logging.INFO,
        "http.request",
        requestId=request_id,
        method=request.method,
        path=request_log_path(request),
        status=response.status_code,
        durationMs=duration_ms,
    )
    return response


def request_id(request: Request) -> str:
    return getattr(request.state, "request_id", None) or new_request_id()


def request_log_path(request: Request) -> str:
    route = request.scope.get("route")
    template = getattr(route, "path_format", None) or getattr(route, "path", None)
    if isinstance(template, str) and template:
        root = request.scope.get("root_path") or ""
        return sanitize_url_path(f"{root}{template}")
    return sanitize_url_path(request.url.path)


# --- Health / readiness ---

@app.get("/health")
async def health() -> dict[str, Any]:
    # Liveness: process is running and can respond. No dependency checks.
    return {
        "ok": True,
        "service": config.SERVICE_NAME,
        "version": config.SERVICE_VERSION,
        "status": "alive",
    }


@app.get("/ready")
async def ready(response: Response) -> dict[str, Any]:
    mongo_ok = False
    worker_count = 0
    online_workers = 0
    if mongo.client is not None:
        try:
            await mongo.client.admin.command("ping")
            mongo_ok = True
            if coordinator is not None:
                workers = await coordinator.list_workers()
                worker_count = len(workers)
                online_workers = sum(1 for w in workers if w.get("status") == "online")
        except Exception:
            mongo_ok = False
    ready_ok = mongo_ok and coordinator is not None and jobs is not None
    if not ready_ok:
        response.status_code = status.HTTP_503_SERVICE_UNAVAILABLE
    return {
        "ok": ready_ok,
        "service": config.SERVICE_NAME,
        "status": "ready" if ready_ok else "not-ready",
        "dependencies": {
            "mongodb": "connected" if mongo_ok else "disconnected",
            "coordinator": "ready" if coordinator is not None else "not-ready",
            "jobs": "ready" if jobs is not None else "not-ready",
        },
        "workers": {"registered": worker_count, "online": online_workers},
    }


@app.get("/metrics")
async def metrics(_: None = Depends(require_metrics_key)) -> Response:
    # Private Prometheus scrape endpoint. Mounted only on the internal service;
    # the public frontend never proxies this path.
    return Response(content=metrics_payload(), media_type=metrics_content_type())


@app.get("/coordination/status")
async def coordination_status(_: None = Depends(require_internal_key)) -> dict[str, Any]:
    c = get_coordinator()
    return {"ok": True, "status": await c.status()}


# --- Worker registration / heartbeat ---

@app.post("/workers/register")
async def register_worker(payload: RegisterWorkerRequest, _: None = Depends(require_internal_key)) -> dict[str, Any]:
    result = await get_coordinator().register_worker(
        name=payload.name,
        capabilities=payload.capabilities,
        metadata=payload.metadata,
        worker_id=payload.workerId,
    )
    log_event(logger, logging.INFO, "worker.registered", workerId=result.get("workerId"), workerName=payload.name)
    return {"ok": True, "worker": result}


@app.post("/workers/{worker_id}/heartbeat")
async def heartbeat_worker(worker_id: str, payload: HeartbeatRequest, response: Response, _: None = Depends(require_internal_key)) -> dict[str, Any]:
    result = await get_coordinator().heartbeat(worker_id=worker_id, metadata=payload.metadata)
    if not result.get("ok"):
        response.status_code = status.HTTP_404_NOT_FOUND
        return result
    return {"ok": True, "worker": result["worker"]}


@app.post("/workers/{worker_id}/deregister")
async def deregister_worker(worker_id: str, _: None = Depends(require_internal_key)) -> dict[str, Any]:
    result = await get_coordinator().deregister(worker_id)
    log_event(logger, logging.INFO, "worker.deregistered", workerId=worker_id, found=bool(result.get("found")))
    return result


@app.get("/workers")
async def list_workers(_: None = Depends(require_internal_key)) -> dict[str, Any]:
    return {"ok": True, "items": await get_coordinator().list_workers()}


# --- Locks (coordination) ---

@app.post("/coordination/locks/{name}/acquire")
async def acquire_lock(name: str, payload: AcquireLockRequest, response: Response, _: None = Depends(require_internal_key)) -> dict[str, Any]:
    result = await get_coordinator().acquire_lock(name=name, owner_worker_id=payload.ownerWorkerId, ttl_seconds=payload.ttlSeconds)
    if not result.get("ok"):
        if result.get("error") == "lock-held":
            response.status_code = status.HTTP_409_CONFLICT
        else:
            response.status_code = status.HTTP_400_BAD_REQUEST
    return result


@app.post("/coordination/locks/{name}/release")
async def release_lock(name: str, payload: ReleaseLockRequest, response: Response, _: None = Depends(require_internal_key)) -> dict[str, Any]:
    result = await get_coordinator().release_lock(name=name, owner_worker_id=payload.ownerWorkerId, fencing_token=payload.fencingToken)
    if not result.get("ok"):
        err = result.get("error")
        if err in {"not-owner", "fencing-token-mismatch"}:
            response.status_code = status.HTTP_409_CONFLICT
        else:
            response.status_code = status.HTTP_400_BAD_REQUEST
    return result


# --- Jobs / processing contracts ---

def _job_error_response(result: dict[str, Any], response: Response) -> dict[str, Any]:
    err = result.get("error")
    if err == "job-not-found":
        response.status_code = status.HTTP_404_NOT_FOUND
    elif err in {"job-not-claimable", "job-not-owned", "job-not-cancellable", "job-not-retryable", "fencing-token-mismatch"}:
        response.status_code = status.HTTP_409_CONFLICT
    else:
        response.status_code = status.HTTP_400_BAD_REQUEST
    return result


@app.post("/jobs", status_code=status.HTTP_201_CREATED)
async def create_job(payload: CreateJobRequest, req: Request, _: None = Depends(require_internal_key)) -> dict[str, Any]:
    from datetime import datetime, timezone

    run_at = None
    if payload.runAt:
        try:
            run_at = datetime.fromisoformat(payload.runAt.replace("Z", "+00:00"))
            if run_at.tzinfo is None:
                run_at = run_at.replace(tzinfo=timezone.utc)
        except Exception:
            raise HTTPException(status_code=400, detail={"ok": False, "error": "invalid-run-at", "requestId": request_id(req)})
    result = await get_jobs().create_job(
        job_type=payload.type,
        payload=payload.payload,
        priority=payload.priority,
        max_attempts=payload.maxAttempts,
        retry_delay_seconds=payload.retryDelaySeconds,
        execution_timeout_seconds=payload.executionTimeoutSeconds,
        idempotency_key=payload.idempotencyKey,
        run_at=run_at,
        metadata={**payload.metadata, "apiRequestId": request_id(req)},
    )
    job = (result or {}).get("job") or {}
    log_event(
        logger,
        logging.INFO,
        "job.created" if not result.get("deduped") else "job.deduped",
        requestId=request_id(req),
        jobId=job.get("jobId"),
        jobType=job.get("type"),
        deduped=bool(result.get("deduped")),
        idempotencyKey=bool(payload.idempotencyKey),
    )
    return result


@app.get("/jobs")
async def list_jobs(status_filter: str | None = None, type: str | None = None, limit: int = 100, _: None = Depends(require_internal_key)) -> dict[str, Any]:
    return {"ok": True, "items": await get_jobs().list_jobs(status=status_filter, job_type=type, limit=limit)}


@app.get("/jobs/{job_id}")
async def get_job(job_id: str, response: Response, _: None = Depends(require_internal_key)) -> dict[str, Any]:
    job = await get_jobs().get_job(job_id)
    if not job:
        response.status_code = status.HTTP_404_NOT_FOUND
        return {"ok": False, "error": "job-not-found"}
    return {"ok": True, "job": job}


@app.post("/jobs/claim-next")
async def claim_next_job(payload: ClaimNextJobRequest, _: None = Depends(require_internal_key)) -> dict[str, Any]:
    result = await get_jobs().claim_next_job(worker_id=payload.workerId, job_types=payload.types or None, lease_seconds=payload.leaseSeconds)
    job = (result or {}).get("job")
    if job:
        req_id = (job.get("metadata") or {}).get("requestId") or (job.get("metadata") or {}).get("apiRequestId")
        log_event(logger, logging.INFO, "job.claimed", requestId=req_id, jobId=job.get("jobId"), jobType=job.get("type"), workerId=payload.workerId, attempt=job.get("attempt"), fencingToken=job.get("fencingToken"))
    return result


@app.post("/jobs/{job_id}/claim")
async def claim_job(job_id: str, payload: ClaimJobRequest, response: Response, _: None = Depends(require_internal_key)) -> dict[str, Any]:
    result = await get_jobs().claim_job(job_id, worker_id=payload.workerId, lease_seconds=payload.leaseSeconds)
    if not result.get("ok"):
        return _job_error_response(result, response)
    job = result.get("job") or {}
    req_id = (job.get("metadata") or {}).get("requestId") or (job.get("metadata") or {}).get("apiRequestId")
    log_event(logger, logging.INFO, "job.claimed", requestId=req_id, jobId=job.get("jobId"), jobType=job.get("type"), workerId=payload.workerId, attempt=job.get("attempt"), fencingToken=job.get("fencingToken"))
    return result


@app.post("/jobs/{job_id}/heartbeat")
async def heartbeat_job(job_id: str, payload: JobHeartbeatRequest, response: Response, _: None = Depends(require_internal_key)) -> dict[str, Any]:
    result = await get_jobs().heartbeat_job(job_id, worker_id=payload.workerId, lease_seconds=payload.leaseSeconds, fencing_token=payload.fencingToken)
    if not result.get("ok"):
        return _job_error_response(result, response)
    job = result.get("job") or {}
    log_event(logger, logging.DEBUG, "job.heartbeat", jobId=job.get("jobId"), workerId=payload.workerId, fencingToken=payload.fencingToken, claimExpiresAt=str(job.get("claimExpiresAt")))
    return result


@app.post("/jobs/{job_id}/complete")
async def complete_job(job_id: str, payload: CompleteJobRequest, response: Response, _: None = Depends(require_internal_key)) -> dict[str, Any]:
    result = await get_jobs().complete_job(job_id, worker_id=payload.workerId, result=payload.result, fencing_token=payload.fencingToken)
    if not result.get("ok"):
        return _job_error_response(result, response)
    job = result.get("job") or {}
    req_id = (job.get("metadata") or {}).get("requestId") or (job.get("metadata") or {}).get("apiRequestId")
    log_event(logger, logging.INFO, "job.completed", requestId=req_id, jobId=job.get("jobId"), jobType=job.get("type"), workerId=payload.workerId, attempt=job.get("attempt"), fencingToken=payload.fencingToken, status=job.get("status"))
    return result


@app.post("/jobs/{job_id}/fail")
async def fail_job(job_id: str, payload: FailJobRequest, response: Response, _: None = Depends(require_internal_key)) -> dict[str, Any]:
    result = await get_jobs().fail_job(
        job_id,
        worker_id=payload.workerId,
        error=payload.error or {"code": "job-failed", "message": "Job failed"},
        retryable=payload.retryable,
        retry_delay_seconds=payload.retryDelaySeconds,
        fencing_token=payload.fencingToken,
    )
    if not result.get("ok"):
        return _job_error_response(result, response)
    job = result.get("job") or {}
    final_status = result.get("status") or job.get("status")
    req_id = (job.get("metadata") or {}).get("requestId") or (job.get("metadata") or {}).get("apiRequestId")
    log_event(
        logger,
        logging.WARN if final_status == "retry_scheduled" else logging.ERROR,
        "job.failed",
        requestId=req_id,
        jobId=job.get("jobId"),
        jobType=job.get("type"),
        workerId=payload.workerId,
        attempt=job.get("attempt"),
        fencingToken=payload.fencingToken,
        status=final_status,
        retryable=bool(payload.retryable),
        retryDecision="scheduled" if final_status == "retry_scheduled" else "none",
        errorCode=(payload.error or {}).get("code"),
        retryAt=str(job.get("nextRunAt")) if job.get("nextRunAt") else None,
    )
    return result


@app.post("/jobs/{job_id}/cancel")
async def cancel_job(job_id: str, response: Response, payload: CancelJobRequest | None = None, _: None = Depends(require_internal_key)) -> dict[str, Any]:
    result = await get_jobs().cancel_job(job_id, reason=(payload.reason if payload else None))
    if not result.get("ok"):
        return _job_error_response(result, response)
    job = result.get("job") or {}
    req_id = (job.get("metadata") or {}).get("requestId") or (job.get("metadata") or {}).get("apiRequestId")
    log_event(logger, logging.INFO, "job.cancelled", requestId=req_id, jobId=job.get("jobId"), jobType=job.get("type"), status=job.get("status"), reasonProvided=bool(payload and payload.reason))
    return result


@app.post("/jobs/{job_id}/retry")
async def retry_job(job_id: str, response: Response, _: None = Depends(require_internal_key)) -> dict[str, Any]:
    result = await get_jobs().retry_job(job_id)
    if not result.get("ok"):
        return _job_error_response(result, response)
    job = result.get("job") or {}
    req_id = (job.get("metadata") or {}).get("requestId") or (job.get("metadata") or {}).get("apiRequestId")
    log_event(logger, logging.INFO, "job.retry_requested", requestId=req_id, jobId=job.get("jobId"), jobType=job.get("type"), status=job.get("status"))
    return result
