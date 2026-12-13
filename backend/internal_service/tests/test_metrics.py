import asyncio
import io
import json
import logging
import sys
import unittest
from unittest import mock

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

        async def run_ok():
            with mock.patch.object(main.config, "INTERNAL_SERVICE_KEY", "real-key"):
                # Dependency is enforced by FastAPI; call it directly here.
                main.require_metrics_key("real-key")
                return await main.metrics(None)

        resp = asyncio.run(run_ok())
        self.assertIsInstance(resp, Response)
        self.assertEqual(resp.media_type, main.metrics_content_type())
        body = resp.body.decode("utf-8", errors="replace")
        self.assertIn("# HELP cpmis_internal_http_requests_total", body)
        self.assertIn("cpmis_worker_jobs_total", body)
        self.assertIn("cpmis_worker_heartbeats_total", body)
        for forbidden in ("real-key", "password", "authorization", "email", "requestId"):
            self.assertNotIn(forbidden, body)


if __name__ == "__main__":
    unittest.main()
