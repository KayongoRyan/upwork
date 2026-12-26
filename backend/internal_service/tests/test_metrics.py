import asyncio
import io
import json
import logging
import sys
import unittest
from unittest import mock

import httpx
from fastapi import Response
from starlette.requests import Request
from starlette.responses import Response as StarletteResponse


def _import_main():
    stub_motor = mock.MagicMock()
    sys.modules.setdefault("motor", stub_motor)
    sys.modules.setdefault("motor.motor_asyncio", stub_motor)
    for mod in ("internal_service.coordinator", "internal_service.db", "internal_service.jobs"):
        if mod not in sys.modules:
            try:
                __import__(mod)
            except Exception:
                sys.modules[mod] = mock.MagicMock()
    from internal_service import main  # type: ignore

    return main


def _sample(name: str, labels: dict[str, str]) -> float:
    from internal_service.metrics import REGISTRY

    value = REGISTRY.get_sample_value(name, labels)
    return float(value) if value is not None else 0.0


class MetricsUnitTests(unittest.TestCase):
    def test_normalizers_are_bounded(self):
        from internal_service.metrics import (
            UNMATCHED_ROUTE,
            normalize_job_type,
            normalize_method,
            normalize_route,
            route_template,
            status_class,
        )

        self.assertEqual(normalize_method("get"), "GET")
        self.assertEqual(normalize_method("TRACE"), "OTHER")
        self.assertEqual(normalize_route("/jobs/{job_id}/claim"), "/jobs/{job_id}/claim")
        self.assertEqual(normalize_route("/jobs/123?token=abc"), UNMATCHED_ROUTE)
        self.assertEqual(normalize_route("not-a-route"), UNMATCHED_ROUTE)

        scope = {"route": mock.Mock(path_format="/jobs/{job_id}"), "root_path": ""}
        self.assertEqual(route_template(scope), "/jobs/{job_id}")
        self.assertEqual(route_template({"path": "/jobs/123"}), UNMATCHED_ROUTE)

        self.assertEqual(status_class(201), "2xx")
        self.assertEqual(status_class(404), "4xx")
        self.assertEqual(status_class(503), "5xx")
        self.assertEqual(status_class("bad"), "unknown")

        self.assertEqual(normalize_job_type("report.monthly-progress"), "report.monthly-progress")
        self.assertEqual(normalize_job_type("internal.secret.custom"), "other")
        self.assertEqual(normalize_job_type(None), "other")

    def test_worker_metrics_record_outcomes_and_heartbeats(self):
        from internal_service.metrics import (
            record_worker_heartbeat,
            record_worker_job,
        )

        completed_labels = {"outcome": "completed", "job_type": "report.monthly-progress"}
        retried_labels = {"outcome": "retried", "job_type": "analytics.predictive"}
        failed_labels = {"outcome": "failed", "job_type": "other"}
        hb_ok = {"result": "success"}
        hb_fail = {"result": "failure"}

        before_completed = _sample("cpmis_worker_jobs_total", completed_labels)
        before_completed_sum = _sample("cpmis_worker_job_duration_seconds_sum", completed_labels)
        before_retried = _sample("cpmis_worker_jobs_total", retried_labels)
        before_failed = _sample("cpmis_worker_jobs_total", failed_labels)
        before_hb_ok = _sample("cpmis_worker_heartbeats_total", hb_ok)
        before_hb_fail = _sample("cpmis_worker_heartbeats_total", hb_fail)

        record_worker_job(job_type="report.monthly-progress", outcome="completed", duration_seconds=0.25)
        record_worker_job(job_type="analytics.predictive", outcome="retried", duration_seconds=1.5)
        record_worker_job(job_type="user.123.secret", outcome="failed", duration_seconds=0.1)
        record_worker_heartbeat(success=True)
        record_worker_heartbeat(success=False)

        self.assertEqual(_sample("cpmis_worker_jobs_total", completed_labels), before_completed + 1)
        self.assertGreater(_sample("cpmis_worker_job_duration_seconds_sum", completed_labels), before_completed_sum)
        self.assertEqual(_sample("cpmis_worker_jobs_total", retried_labels), before_retried + 1)
        self.assertEqual(_sample("cpmis_worker_jobs_total", failed_labels), before_failed + 1)
        self.assertEqual(_sample("cpmis_worker_heartbeats_total", hb_ok), before_hb_ok + 1)
        self.assertEqual(_sample("cpmis_worker_heartbeats_total", hb_fail), before_hb_fail + 1)


class FastApiMetricsTests(unittest.TestCase):
    def _make_request(self, path: str, method: str = "GET", headers: list[tuple[bytes, bytes]] | None = None):
        scope = {
            "type": "http",
            "http_version": "1.1",
            "method": method,
            "scheme": "http",
            "path": path,
            "raw_path": path.encode("utf-8"),
            "query_string": b"",
            "root_path": "",
            "headers": headers or [],
            "client": ("127.0.0.1", 1234),
            "server": ("testserver", 80),
        }
        return Request(scope)

    def test_http_middleware_counts_success_error_and_unmatched_routes(self):
        main = _import_main()
        from internal_service.metrics import REGISTRY

        route_labels = {"method": "GET", "route": "/jobs/{job_id}", "status_class": "2xx"}
        err_labels = {"method": "GET", "route": "/jobs/{job_id}", "status_class": "5xx"}
        unmatched_labels = {"method": "GET", "route": "unmatched", "status_class": "4xx"}

        before_route = _sample("cpmis_internal_http_requests_total", route_labels)
        before_err = _sample("cpmis_internal_http_requests_total", err_labels)
        before_unmatched = _sample("cpmis_internal_http_requests_total", unmatched_labels)

        async def ok_next(request):
            request.scope["route"] = mock.Mock(path_format="/jobs/{job_id}")
            return StarletteResponse("ok", status_code=200)

        async def boom_next(request):
            request.scope["route"] = mock.Mock(path_format="/jobs/{job_id}")
            raise RuntimeError("boom")

        async def missing_next(_request):
            # No route template set -> unmatched.
            return StarletteResponse("missing", status_code=404)

        ok_resp = asyncio.run(main.request_context_middleware(self._make_request("/jobs/123"), ok_next))
        self.assertEqual(ok_resp.status_code, 200)

        with self.assertRaises(RuntimeError):
            asyncio.run(main.request_context_middleware(self._make_request("/jobs/123"), boom_next))

        miss_resp = asyncio.run(main.request_context_middleware(self._make_request("/secret/user@example.com?token=x"), missing_next))
        self.assertEqual(miss_resp.status_code, 404)

        self.assertEqual(_sample("cpmis_internal_http_requests_total", route_labels), before_route + 1)
        self.assertEqual(_sample("cpmis_internal_http_requests_total", err_labels), before_err + 1)
        self.assertEqual(_sample("cpmis_internal_http_requests_total", unmatched_labels), before_unmatched + 1)

        payload = main.metrics_payload().decode("utf-8", errors="replace")
        self.assertIn("cpmis_internal_http_requests_total", payload)
        self.assertIn("cpmis_internal_http_request_duration_seconds", payload)
        for forbidden in ("user@example.com", "token=x", "/secret/user@example.com", "requestId", "job_123_secret"):
            self.assertNotIn(forbidden, payload)

        # Sanity: registry can render content type.
        self.assertTrue(main.metrics_content_type())
        # Ensure the histogram family exists.
        names = {m.name for m in REGISTRY.collect()}
        self.assertIn("cpmis_internal_http_request_duration_seconds", names)

    def test_metrics_endpoint_requires_key_and_returns_prometheus_payload(self):
        main = _import_main()

        with mock.patch.object(main.config, "INTERNAL_SERVICE_KEY", ""):
            with self.assertRaises(Exception) as missing:
                main.require_metrics_key(None)
        self.assertEqual(getattr(missing.exception, "status_code", None), 503)

        with mock.patch.object(main.config, "INTERNAL_SERVICE_KEY", "real-key"):
            with self.assertRaises(Exception) as bad:
                main.require_metrics_key("wrong")
        self.assertEqual(getattr(bad.exception, "status_code", None), 401)

        with mock.patch.object(main.config, "INTERNAL_SERVICE_KEY", "real-key"):
            with self.assertRaises(Exception) as bad_bearer:
                main.require_metrics_key(None, "Bearer wrong")
        self.assertEqual(getattr(bad_bearer.exception, "status_code", None), 401)

        with mock.patch.object(main.config, "INTERNAL_SERVICE_KEY", "real-key"):
            with self.assertRaises(Exception) as missing_creds:
                main.require_metrics_key(None, None)
        self.assertEqual(getattr(missing_creds.exception, "status_code", None), 401)

        async def run_ok():
            with mock.patch.object(main.config, "INTERNAL_SERVICE_KEY", "real-key"):
                # Dependency is enforced by FastAPI; call it directly here.
                main.require_metrics_key("real-key")
                return await main.metrics(None)

        async def run_ok_bearer():
            with mock.patch.object(main.config, "INTERNAL_SERVICE_KEY", "real-key"):
                main.require_metrics_key(None, "Bearer real-key")
                return await main.metrics(None)

        resp = asyncio.run(run_ok())
        self.assertIsInstance(resp, Response)
        self.assertEqual(resp.media_type, main.metrics_content_type())
        body = resp.body.decode("utf-8", errors="replace")
        self.assertIn("# HELP cpmis_internal_http_requests_total", body)
        self.assertIn("cpmis_worker_jobs_total", body)
        self.assertIn("cpmis_worker_heartbeats_total", body)

        bearer_resp = asyncio.run(run_ok_bearer())
        self.assertEqual(bearer_resp.status_code, 200)
        bearer_body = bearer_resp.body.decode("utf-8", errors="replace")
        self.assertIn("cpmis_internal_http_requests_total", bearer_body)

        for forbidden in ("real-key", "password", "authorization", "email", "requestId"):
            self.assertNotIn(forbidden, body)
            self.assertNotIn(forbidden, bearer_body)


class WorkerRunnerMetricsTests(unittest.IsolatedAsyncioTestCase):
    async def test_job_outcomes_and_heartbeats_update_metrics(self):
        from internal_service.worker import WorkerRunner

        completed = {"outcome": "completed", "job_type": "report.monthly-progress"}
        retried = {"outcome": "retried", "job_type": "internal.echo"}
        failed = {"outcome": "failed", "job_type": "analytics.predictive"}
        unsupported = {"outcome": "failed", "job_type": "other"}
        hb_ok = {"result": "success"}
        hb_fail = {"result": "failure"}

        before = {
            "completed": _sample("cpmis_worker_jobs_total", completed),
            "completed_sum": _sample("cpmis_worker_job_duration_seconds_sum", completed),
            "retried": _sample("cpmis_worker_jobs_total", retried),
            "failed": _sample("cpmis_worker_jobs_total", failed),
            "unsupported": _sample("cpmis_worker_jobs_total", unsupported),
            "hb_ok": _sample("cpmis_worker_heartbeats_total", hb_ok),
            "hb_fail": _sample("cpmis_worker_heartbeats_total", hb_fail),
        }

        coordinator = mock.Mock()
        # First heartbeat succeeds, then coordinator reports missing worker (failure), then raises.
        coordinator.heartbeat = mock.AsyncMock(side_effect=[{"workerId": "wrk_test"}, None, RuntimeError("db down")])

        jobs = mock.Mock()
        jobs.heartbeat_job = mock.AsyncMock(return_value={"ok": True, "job": {"jobId": "x"}})
        jobs.complete_job = mock.AsyncMock(return_value={"ok": True, "job": {"jobId": "job_ok", "status": "succeeded"}})
        jobs.fail_job = mock.AsyncMock(side_effect=[
            {"ok": True, "status": "retry_scheduled", "job": {"jobId": "job_retry", "status": "retry_scheduled", "nextRunAt": "2026-01-01T00:00:00Z"}},
            {"ok": True, "status": "dead_letter", "job": {"jobId": "job_fail", "status": "dead_letter"}},
            {"ok": True, "status": "dead_letter", "job": {"jobId": "job_unsupported", "status": "dead_letter"}},
        ])

        async def ok_handler(_job, _ctx):
            return {"ok": True}

        async def retry_handler(_job, _ctx):
            raise RuntimeError("transient")

        async def fail_handler(_job, _ctx):
            from internal_service.processing.errors import NonRetryableJobError

            raise NonRetryableJobError("bad input", code="bad-input")

        registry = mock.Mock()
        registry.get = mock.Mock(side_effect=[ok_handler, retry_handler, fail_handler, None])

        runner = WorkerRunner(
            db_manager=mock.Mock(),
            job_store=jobs,
            coordinator=coordinator,
            registry=registry,
            worker_id="wrk_test",
            worker_name="wrk_test",
        )

        # Heartbeats: success, missing-worker failure, exception failure.
        self.assertIsNotNone(await runner._heartbeat_worker())
        self.assertIsNone(await runner._heartbeat_worker())
        self.assertIsNone(await runner._heartbeat_worker())

        # Completed job.
        await runner._process_claimed_job({
            "jobId": "job_ok",
            "type": "report.monthly-progress",
            "attempt": 1,
            "fencingToken": 1,
            "metadata": {"requestId": "req-metrics-ok"},
        })

        # Retried job (generic exception -> retryable path, store returns retry_scheduled).
        await runner._process_claimed_job({
            "jobId": "job_retry",
            "type": "internal.echo",
            "attempt": 1,
            "fencingToken": 2,
            "metadata": {},
        })

        # Failed job (non-retryable).
        await runner._process_claimed_job({
            "jobId": "job_fail",
            "type": "analytics.predictive",
            "attempt": 1,
            "fencingToken": 3,
            "metadata": {},
        })

        # Unsupported job type (handler missing -> fail, counted as failed/other).
        await runner._process_claimed_job({
            "jobId": "job_unsupported",
            "type": "some.unknown.type",
            "attempt": 1,
            "fencingToken": 4,
            "metadata": {},
        })

        self.assertEqual(_sample("cpmis_worker_heartbeats_total", hb_ok), before["hb_ok"] + 1)
        self.assertEqual(_sample("cpmis_worker_heartbeats_total", hb_fail), before["hb_fail"] + 2)

        self.assertEqual(_sample("cpmis_worker_jobs_total", completed), before["completed"] + 1)
        self.assertGreater(_sample("cpmis_worker_job_duration_seconds_sum", completed), before["completed_sum"])
        self.assertEqual(_sample("cpmis_worker_jobs_total", retried), before["retried"] + 1)
        self.assertEqual(_sample("cpmis_worker_jobs_total", failed), before["failed"] + 1)
        self.assertEqual(_sample("cpmis_worker_jobs_total", unsupported), before["unsupported"] + 1)

        # Ensure no sensitive IDs leak into exported metrics.
        payload = __import__("internal_service.metrics", fromlist=["metrics_payload"]).metrics_payload().decode("utf-8", errors="replace")
        for forbidden in ("job_ok", "job_retry", "job_fail", "job_unsupported", "req-metrics-ok", "wrk_test", "user@example.com"):
            self.assertNotIn(forbidden, payload)


class FastApiMetricsASGIIntegrationTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.main = _import_main()
        self._orig_key = self.main.config.INTERNAL_SERVICE_KEY
        self._orig_coord = self.main.coordinator
        self._orig_jobs = self.main.jobs
        self.main.config.INTERNAL_SERVICE_KEY = "test-metrics-key"

        fake_jobs = mock.Mock()
        fake_jobs.get_job = mock.AsyncMock(return_value=None)
        fake_jobs.list_jobs = mock.AsyncMock(side_effect=RuntimeError("forced-boom"))
        self.fake_jobs = fake_jobs
        self.main.jobs = fake_jobs
        self.main.coordinator = mock.Mock()

        transport = httpx.ASGITransport(app=self.main.app, raise_app_exceptions=False)
        self.client = httpx.AsyncClient(transport=transport, base_url="http://testserver")

    async def asyncTearDown(self):
        await self.client.aclose()
        self.main.config.INTERNAL_SERVICE_KEY = self._orig_key
        self.main.coordinator = self._orig_coord
        self.main.jobs = self._orig_jobs

    async def test_real_routes_record_template_labels_404_5xx_and_auth(self):
        labels_ok = {"method": "GET", "route": "/health", "status_class": "2xx"}
        labels_matched_404 = {"method": "GET", "route": "/jobs/{job_id}", "status_class": "4xx"}
        labels_unmatched = {"method": "GET", "route": "unmatched", "status_class": "4xx"}
        labels_5xx = {"method": "GET", "route": "/jobs", "status_class": "5xx"}
        labels_metrics = {"method": "GET", "route": "/metrics", "status_class": "2xx"}

        before_ok = _sample("cpmis_internal_http_requests_total", labels_ok)
        before_matched_404 = _sample("cpmis_internal_http_requests_total", labels_matched_404)
        before_unmatched = _sample("cpmis_internal_http_requests_total", labels_unmatched)
        before_5xx = _sample("cpmis_internal_http_requests_total", labels_5xx)
        before_metrics = _sample("cpmis_internal_http_requests_total", labels_metrics)

        ok = await self.client.get("/health")
        self.assertEqual(ok.status_code, 200)
        self.assertEqual(ok.json()["status"], "alive")

        # Real matched route with a non-existent ID: route template must be used, not raw ID.
        matched_404 = await self.client.get(
            "/jobs/job-secret-123",
            headers={"x-internal-service-key": "test-metrics-key"},
        )
        self.assertEqual(matched_404.status_code, 404)

        # Real unmatched route: must collapse to "unmatched" (no raw path/token leakage).
        unmatched = await self.client.get("/nope/user@example.com?token=supersecret")
        self.assertEqual(unmatched.status_code, 404)

        # Real matched route that throws: 5xx must be counted under route template.
        boom = await self.client.get("/jobs", headers={"x-internal-service-key": "test-metrics-key"})
        self.assertEqual(boom.status_code, 500)

        # Metrics endpoint auth (real app routing/dependency).
        no_auth = await self.client.get("/metrics")
        self.assertEqual(no_auth.status_code, 401)
        bad_auth = await self.client.get("/metrics", headers={"x-internal-service-key": "wrong"})
        self.assertEqual(bad_auth.status_code, 401)
        bad_bearer = await self.client.get("/metrics", headers={"authorization": "Bearer wrong"})
        self.assertEqual(bad_bearer.status_code, 401)

        metrics = await self.client.get("/metrics", headers={"x-internal-service-key": "test-metrics-key"})
        self.assertEqual(metrics.status_code, 200)
        self.assertIn("text/plain", metrics.headers.get("content-type", ""))
        body = metrics.text

        bearer_metrics = await self.client.get("/metrics", headers={"authorization": "Bearer test-metrics-key"})
        self.assertEqual(bearer_metrics.status_code, 200)
        self.assertIn("cpmis_internal_http_requests_total", bearer_metrics.text)

        self.assertGreater(_sample("cpmis_internal_http_requests_total", labels_ok), before_ok)
        self.assertGreater(_sample("cpmis_internal_http_requests_total", labels_matched_404), before_matched_404)
        self.assertGreater(_sample("cpmis_internal_http_requests_total", labels_unmatched), before_unmatched)
        self.assertGreater(_sample("cpmis_internal_http_requests_total", labels_5xx), before_5xx)
        self.assertGreater(_sample("cpmis_internal_http_requests_total", labels_metrics), before_metrics)

        # Route template label present; raw ID must not become a label/value.
        self.assertIn('route="/jobs/{job_id}"', body)
        self.assertIn('route="unmatched"', body)
        self.assertIn('status_class="5xx"', body)
        self.assertIn("cpmis_internal_http_request_duration_seconds_bucket", body)

        for forbidden in (
            "job-secret-123",
            "/jobs/job-secret-123",
            "user@example.com",
            "supersecret",
            "token=supersecret",
            "/nope/user@example.com",
            "test-metrics-key",
            "requestId=",
        ):
            self.assertNotIn(forbidden, body)


if __name__ == "__main__":
    unittest.main()
