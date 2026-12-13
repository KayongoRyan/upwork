from __future__ import annotations

import asyncio
import logging
import os
import signal
import socket
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any

from . import config
from .coordinator import WorkerCoordinator
from .db import MongoManager
from .jobs import JobStore
from .metrics import (
    OUTCOME_COMPLETED,
    OUTCOME_FAILED,
    OUTCOME_RETRIED,
    record_worker_heartbeat,
    record_worker_job,
    start_metrics_server,
)
from .observability import configure_json_logging, log_event
from .processing.errors import NonRetryableJobError, RetryableJobError
from .processing.registry import HandlerRegistry

log = logging.getLogger("cpmis.internal.worker")


def _env(name: str, default: str) -> str:
    v = os.getenv(name)
    return v if v is not None and v != "" else default


@dataclass
class WorkerContext:
    worker_id: str
    worker_name: str
    job: dict[str, Any]
    fencing_token: int | None


class WorkerRunner:
    def __init__(
        self,
        *,
        db_manager: MongoManager | None = None,
        job_store: JobStore | None = None,
        coordinator: WorkerCoordinator | None = None,
        registry: HandlerRegistry | None = None,
        worker_id: str | None = None,
        worker_name: str | None = None,
        job_types: list[str] | None = None,
        poll_interval_seconds: float = 2.0,
        heartbeat_interval_seconds: float | None = None,
        heartbeat_file: str | None = None,
    ) -> None:
        self.db_manager = db_manager or MongoManager()
        self.jobs = job_store
        self.coordinator = coordinator
        self.registry = registry or HandlerRegistry()
        self.worker_id = worker_id or _env("INTERNAL_WORKER_ID", f"wrk_{socket.gethostname().replace('.', '_')}_{os.getpid()}")
        self.worker_name = worker_name or _env("INTERNAL_WORKER_NAME", self.worker_id)
        self.job_types = [t.strip() for t in (job_types or [s.strip() for s in _env("INTERNAL_WORKER_JOB_TYPES", "").split(",") if s.strip()])]
        self.poll_interval_seconds = max(0.2, float(_env("INTERNAL_WORKER_POLL_INTERVAL_SECONDS", str(poll_interval_seconds))))
        self.heartbeat_interval_seconds = max(
            1.0,
            float(_env("INTERNAL_WORKER_HEARTBEAT_INTERVAL_SECONDS", str(heartbeat_interval_seconds or max(5, config.WORKER_HEARTBEAT_TTL_SECONDS // 2)))),
        )
        self.heartbeat_file = (
            heartbeat_file
            if heartbeat_file is not None
            else (_env("INTERNAL_WORKER_HEALTH_FILE", "").strip() or None)
        )
        self._stop = asyncio.Event()
        self._registered = False

    def request_stop(self) -> None:
        self._stop.set()

    async def start(self) -> None:
        configure_json_logging(config.SERVICE_NAME)
        db = await self.db_manager.connect()
        self.coordinator = self.coordinator or WorkerCoordinator(db, worker_ttl_seconds=config.WORKER_HEARTBEAT_TTL_SECONDS, lock_ttl_seconds=config.LOCK_TTL_SECONDS)
        self.jobs = self.jobs or JobStore(
            db,
            default_max_attempts=config.JOB_DEFAULT_MAX_ATTEMPTS,
            default_retry_delay_seconds=config.JOB_DEFAULT_RETRY_DELAY_SECONDS,
            default_lease_seconds=config.JOB_CLAIM_LEASE_SECONDS,
            default_execution_timeout_seconds=config.JOB_EXECUTION_TIMEOUT_SECONDS,
        )
        worker = await self.coordinator.register_worker(
            name=self.worker_name,
            worker_id=self.worker_id,
            capabilities=self.job_types or ["*"],
            metadata={"pid": os.getpid(), "hostname": socket.gethostname(), "version": config.SERVICE_VERSION},
        )
        self.worker_id = str(worker["workerId"])
        self._registered = True
        self._touch_heartbeat_file()
        log_event(log, logging.INFO, "worker.started", workerId=self.worker_id, workerName=self.worker_name, jobTypes=self.job_types or ["*"], heartbeatFile=self.heartbeat_file)

    async def stop(self) -> None:
        if self._registered and self.coordinator is not None:
            try:
                await self.coordinator.deregister(self.worker_id)
            except Exception:
                log_event(log, logging.WARNING, "worker.deregister_failed", workerId=self.worker_id)
        await self.db_manager.close()
        self._registered = False
        log_event(log, logging.INFO, "worker.stopped", workerId=self.worker_id)

    async def run_forever(self) -> None:
        await self.start()
        try:
            while not self._stop.is_set():
                processed = await self.run_once()
                # Liveness is refreshed inside run_once only after a successful coordinator
                # heartbeat. Do not touch the health file here: doing so would keep an idle
                # worker "healthy" even when its coordinator heartbeats are failing.
                if not processed:
                    try:
                        await asyncio.wait_for(self._stop.wait(), timeout=self.poll_interval_seconds)
                    except asyncio.TimeoutError:
                        pass
        finally:
            await self.stop()

    def _touch_heartbeat_file(self) -> None:
        path = self.heartbeat_file
        if not path:
            return
        try:
            directory = os.path.dirname(path)
            if directory:
                os.makedirs(directory, exist_ok=True)
            with open(path, "w", encoding="utf-8") as fh:
                fh.write(datetime.now(timezone.utc).isoformat().replace("+00:00", "Z") + "\n")
        except Exception:
            log_event(log, logging.WARNING, "worker.heartbeat_file_write_failed", workerId=self.worker_id)

    async def _heartbeat_worker(self) -> dict[str, Any] | None:
        """Send a coordinator heartbeat and return it only when it was accepted.

        A missing worker document (``None``) is a failed heartbeat, not a success: the
        health file must not be refreshed for a worker the coordinator no longer knows.
        """
        assert self.coordinator is not None
        try:
            heartbeat = await self.coordinator.heartbeat(
                self.worker_id,
                metadata={"lastLoopAt": datetime.now(timezone.utc).isoformat()},
            )
        except Exception:
            record_worker_heartbeat(success=False)
            log_event(log, logging.WARNING, "worker.heartbeat_failed", workerId=self.worker_id)
            return None
        if not heartbeat:
            record_worker_heartbeat(success=False)
            log_event(log, logging.WARNING, "worker.heartbeat_rejected", workerId=self.worker_id)
            return None
        record_worker_heartbeat(success=True)
        return heartbeat

    async def run_once(self) -> bool:
        assert self.jobs is not None
        assert self.coordinator is not None
        # Order matters: refresh liveness only after the coordinator accepts the heartbeat.
        # Touching before (or regardless of) the heartbeat would keep an idle worker healthy
        # even while it is failing to renew its registration and going stale in MongoDB.
        if await self._heartbeat_worker() is not None:
            self._touch_heartbeat_file()
        claim = await self.jobs.claim_next_job(worker_id=self.worker_id, job_types=self.job_types or None)
        job = claim.get("job") if isinstance(claim, dict) else None
        if not job:
            return False
        await self._process_claimed_job(job)
        return True

    async def _process_claimed_job(self, job: dict[str, Any]) -> None:
        assert self.jobs is not None
        job_id = str(job["jobId"])
        job_type = str(job.get("type") or "")
        attempt = job.get("attempt")
        fencing_token = job.get("fencingToken")
        meta = job.get("metadata") if isinstance(job.get("metadata"), dict) else {}
        request_id = meta.get("requestId") or meta.get("apiRequestId")
        handler = self.registry.get(job_type)
        started = time.perf_counter()
        log_event(log, logging.INFO, "job.started", requestId=request_id, jobId=job_id, jobType=job_type, workerId=self.worker_id, attempt=attempt, fencingToken=fencing_token)
        # Mark worker active at job start; ongoing liveness is refreshed by hb_loop on successful job heartbeats.
        self._touch_heartbeat_file()
        if handler is None:
            result = await self.jobs.fail_job(
                job_id,
                worker_id=self.worker_id,
                error={"code": "unsupported-job-type", "message": f"No handler registered for job type '{job_type}'"},
                retryable=False,
                fencing_token=fencing_token,
            )
            duration_seconds = time.perf_counter() - started
            duration_ms = round(duration_seconds * 1000, 2)
            record_worker_job(job_type=job_type, outcome=OUTCOME_FAILED, duration_seconds=duration_seconds)
            final = (result or {}).get("job") or {}
            log_event(log, logging.ERROR, "job.failed", requestId=request_id, jobId=job_id, jobType=job_type, workerId=self.worker_id, attempt=attempt, fencingToken=fencing_token, durationMs=duration_ms, status=(result or {}).get("status") or final.get("status") or "failed", errorCode="unsupported-job-type", retryable=False, retryDecision="none")
            return

        stop_hb = asyncio.Event()

        async def hb_loop() -> None:
            interval = min(self.heartbeat_interval_seconds, max(1.0, float(config.JOB_CLAIM_LEASE_SECONDS) / 3.0))
            while not stop_hb.is_set():
                try:
                    await asyncio.wait_for(stop_hb.wait(), timeout=interval)
                except asyncio.TimeoutError:
                    pass
                if stop_hb.is_set():
                    break
                try:
                    hb = await self.jobs.heartbeat_job(job_id, worker_id=self.worker_id, fencing_token=fencing_token)
                    if not hb.get("ok"):
                        log_event(log, logging.WARNING, "job.heartbeat_rejected", requestId=request_id, jobId=job_id, jobType=job_type, workerId=self.worker_id, attempt=attempt, fencingToken=fencing_token, error=hb.get("error"))
                        stop_hb.set()
                        return
                    # Reflect actual worker activity: only touch liveness file after a successful
                    # job heartbeat/lease renewal. This keeps long-running jobs healthy, but a stuck
                    # handler that prevents heartbeats from succeeding will go stale.
                    self._touch_heartbeat_file()
                except Exception:
                    log_event(log, logging.WARNING, "job.heartbeat_error", requestId=request_id, jobId=job_id, jobType=job_type, workerId=self.worker_id, attempt=attempt, fencingToken=fencing_token)

        hb_task = asyncio.create_task(hb_loop())
        try:
            result_payload = await handler(WorkerContext(worker_id=self.worker_id, worker_name=self.worker_name, job=job, fencing_token=fencing_token))
            if not isinstance(result_payload, dict):
                result_payload = {"value": result_payload}
            stop_hb.set()
            await hb_task
            complete = await self.jobs.complete_job(job_id, worker_id=self.worker_id, result=result_payload, fencing_token=fencing_token)
            duration_seconds = time.perf_counter() - started
            duration_ms = round(duration_seconds * 1000, 2)
            if not complete.get("ok"):
                record_worker_job(job_type=job_type, outcome=OUTCOME_FAILED, duration_seconds=duration_seconds)
                log_event(log, logging.WARNING, "job.complete_rejected", requestId=request_id, jobId=job_id, jobType=job_type, workerId=self.worker_id, attempt=attempt, fencingToken=fencing_token, durationMs=duration_ms, error=complete.get("error"))
                return
            record_worker_job(job_type=job_type, outcome=OUTCOME_COMPLETED, duration_seconds=duration_seconds)
            log_event(log, logging.INFO, "job.completed", requestId=request_id, jobId=job_id, jobType=job_type, workerId=self.worker_id, attempt=attempt, fencingToken=fencing_token, durationMs=duration_ms, status="succeeded", retryDecision="none")
        except asyncio.CancelledError:
            stop_hb.set()
            try:
                await hb_task
            except Exception:
                pass
            raise
        except (RetryableJobError, NonRetryableJobError, Exception) as exc:
            stop_hb.set()
            try:
                await hb_task
            except Exception:
                pass
            retryable = not isinstance(exc, NonRetryableJobError)
            if isinstance(exc, RetryableJobError):
                retryable = True
            err = {
                "code": getattr(exc, "code", exc.__class__.__name__),
                "message": str(exc)[:500],
                "type": exc.__class__.__name__,
            }
            fail = await self.jobs.fail_job(job_id, worker_id=self.worker_id, error=err, retryable=retryable, fencing_token=fencing_token)
            duration_seconds = time.perf_counter() - started
            duration_ms = round(duration_seconds * 1000, 2)
            final_status = (fail or {}).get("status") or ((fail or {}).get("job") or {}).get("status") or ("retry_scheduled" if retryable and (fail or {}).get("ok") else "failed")
            record_worker_job(
                job_type=job_type,
                outcome=OUTCOME_RETRIED if final_status == "retry_scheduled" else OUTCOME_FAILED,
                duration_seconds=duration_seconds,
            )
            retry_decision = "scheduled" if final_status == "retry_scheduled" else "none"
            log_event(
                log,
                logging.WARNING if retry_decision == "scheduled" else logging.ERROR,
                "job.failed",
                requestId=request_id,
                jobId=job_id,
                jobType=job_type,
                workerId=self.worker_id,
                attempt=attempt,
                fencingToken=fencing_token,
                durationMs=duration_ms,
                status=final_status,
                errorCode=err["code"],
                # Do not log unrestricted error messages; errorCode + status carry safe diagnostics.
                retryable=retryable,
                retryDecision=retry_decision,
                retryAt=str(((fail or {}).get("job") or {}).get("nextRunAt")) if ((fail or {}).get("job") or {}).get("nextRunAt") else None,
            )


async def main() -> None:
    configure_json_logging(config.SERVICE_NAME)
    # Private Prometheus scrape endpoint (no business routes live here).
    if not start_metrics_server(config.WORKER_METRICS_HOST, config.WORKER_METRICS_PORT):
        log_event(log, logging.WARNING, "worker.metrics_server_failed", port=config.WORKER_METRICS_PORT)
    runner = WorkerRunner()
    loop = asyncio.get_running_loop()
    stop_event = asyncio.Event()

    def _signal(*_args: Any) -> None:
        log_event(log, logging.INFO, "worker.signal_received", workerId=runner.worker_id)
        runner.request_stop()
        stop_event.set()

    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, _signal)
        except NotImplementedError:
            # Windows Proactor loop may not support add_signal_handler for SIGTERM in some contexts.
            signal.signal(sig, lambda *_a: _signal())

    run_task = asyncio.create_task(runner.run_forever())
    await run_task


if __name__ == "__main__":
    asyncio.run(main())
