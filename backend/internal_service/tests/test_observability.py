import asyncio
import io
import json
import logging
import os
import sys
import tempfile
import time
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

from fastapi import Response


class ObservabilityTests(unittest.TestCase):
    def test_normalize_request_id_accepts_safe_and_rejects_unsafe(self):
        from internal_service.observability import normalize_request_id

        self.assertEqual(normalize_request_id("req-123.abc:XYZ"), "req-123.abc:XYZ")
        self.assertEqual(normalize_request_id("  abc  "), "abc")
        self.assertIsNone(normalize_request_id(""))
        self.assertIsNone(normalize_request_id("bad value"))
        self.assertIsNone(normalize_request_id("bad\nvalue"))
        self.assertIsNone(normalize_request_id("x" * 129))
        self.assertIsNone(normalize_request_id(None))

    def test_sanitize_url_path_drops_query_string_by_default(self):
        from internal_service.observability import sanitize_url_path

        self.assertEqual(
            sanitize_url_path("/jobs?token=abc&status=queued&access_token=x"),
            "/jobs",
        )

    def test_request_middleware_propagates_ids_and_sanitizes_logged_paths(self):
        from starlette.requests import Request
        from starlette.responses import Response as StarletteResponse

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

        def make_request(header_value=None):
            headers = []
            if header_value is not None:
                headers.append((b"x-request-id", header_value.encode("utf-8")))
            scope = {
                "type": "http",
                "http_version": "1.1",
                "method": "GET",
                "scheme": "http",
                "path": "/jobs",
                "raw_path": b"/jobs?token=secret-value",
                "query_string": b"token=secret-value",
                "root_path": "",
                "headers": headers,
                "client": ("127.0.0.1", 1234),
                "server": ("testserver", 80),
            }
            return Request(scope)

        async def call_next(_request):
            return StarletteResponse("ok")

        stream = io.StringIO()
        handler = logging.StreamHandler(stream)
        handler.setFormatter(__import__("internal_service.observability", fromlist=["JsonFormatter"]).JsonFormatter())
        log = logging.getLogger("cpmis.internal.api")
        old_handlers, old_level, old_propagate = log.handlers[:], log.level, log.propagate
        log.handlers = [handler]
        log.setLevel(logging.INFO)
        log.propagate = False
        try:
            safe_response = asyncio.run(main.request_context_middleware(make_request("req-123.abc:XYZ"), call_next))
            generated_response = asyncio.run(main.request_context_middleware(make_request("bad value"), call_next))
            missing_response = asyncio.run(main.request_context_middleware(make_request(None), call_next))
        finally:
            log.handlers, log.level, log.propagate = old_handlers, old_level, old_propagate

        self.assertEqual(safe_response.headers["x-request-id"], "req-123.abc:XYZ")
        self.assertNotEqual(generated_response.headers["x-request-id"], "bad value")
        self.assertRegex(
            generated_response.headers["x-request-id"],
            r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
        )
        self.assertRegex(
            missing_response.headers["x-request-id"],
            r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
        )
        entries = [json.loads(line) for line in stream.getvalue().splitlines() if line.strip()]
        request_logs = [entry for entry in entries if entry.get("event") == "http.request"]
        self.assertEqual(len(request_logs), 3)
        self.assertEqual(request_logs[0]["requestId"], "req-123.abc:XYZ")
        self.assertEqual(request_logs[0]["meta"]["path"], "/jobs")
        dumped = json.dumps(request_logs)
        self.assertNotIn("secret-value", dumped)
        self.assertNotIn("token=", dumped)

    def test_redact_value_redacts_secrets_pii_and_mongo_uri(self):
        from internal_service.observability import redact_value

        redacted = redact_value({
            "password": "pw",
            "apiKey": "k",
            "nested": {
                "otp": "123456",
                "safe": "ok",
                "email": "a@b.com",
                "phone": "+250700000000",
                "resetCode": "1234",
                "verificationCode": "9999",
                "credential": "cred",
            },
            "mongodbUri": "mongodb://user:secret@mongo:27017/db",
            "path": "/x?session=abc&id=1",
        })
        self.assertEqual(redacted["password"], "[REDACTED]")
        self.assertEqual(redacted["apiKey"], "[REDACTED]")
        self.assertEqual(redacted["nested"]["otp"], "[REDACTED]")
        self.assertEqual(redacted["nested"]["email"], "[REDACTED]")
        self.assertEqual(redacted["nested"]["phone"], "[REDACTED]")
        self.assertEqual(redacted["nested"]["resetCode"], "[REDACTED]")
        self.assertEqual(redacted["nested"]["verificationCode"], "[REDACTED]")
        self.assertEqual(redacted["nested"]["credential"], "[REDACTED]")
        self.assertEqual(redacted["nested"]["safe"], "ok")
        self.assertNotIn("user:secret", str(redacted["mongodbUri"]))
        # query strings dropped by default
        self.assertEqual(redacted["path"], "/x")

    def test_json_formatter_emits_required_fields(self):
        from internal_service.observability import JsonFormatter

        record = logging.LogRecord(
            name="cpmis.internal.worker",
            level=logging.INFO,
            pathname=__file__,
            lineno=1,
            msg="job.failed",
            args=(),
            exc_info=None,
        )
        record.event = "job.failed"
        record.requestId = "req-1"
        record.jobId = "job_1"
        record.workerId = "wrk_1"
        record.durationMs = 12.5
        record.meta = {"attempt": 2, "password": "secret", "status": "retry_scheduled"}
        line = JsonFormatter().format(record)
        entry = json.loads(line)
        self.assertEqual(entry["level"], "info")
        self.assertEqual(entry["event"], "job.failed")
        self.assertEqual(entry["requestId"], "req-1")
        self.assertEqual(entry["jobId"], "job_1")
        self.assertEqual(entry["workerId"], "wrk_1")
        self.assertEqual(entry["durationMs"], 12.5)
        self.assertEqual(entry["service"], "cpmis-internal")
        self.assertIn("ts", entry)
        self.assertEqual(entry["meta"]["password"], "[REDACTED]")
        self.assertEqual(entry["meta"]["status"], "retry_scheduled")

    def test_json_formatter_sanitizes_formatted_message_args(self):
        from internal_service.observability import JsonFormatter

        record = logging.LogRecord(
            name="cpmis.internal.api",
            level=logging.WARNING,
            pathname=__file__,
            lineno=1,
            msg="login failed url=%s password=%s token=%s email=%s",
            args=(
                "https://app.example.com/callback?code=xyz&state=1",
                "hunter2",
                "abc123",
                "a@b.com",
            ),
            exc_info=None,
        )
        entry = json.loads(JsonFormatter().format(record))
        dumped = json.dumps(entry)
        for secret in ("hunter2", "abc123", "a@b.com", "code=xyz", "state=1"):
            self.assertNotIn(secret, dumped)
        self.assertIn("[REDACTED]", entry["message"])
        self.assertIn("https://app.example.com/callback", entry["message"])

    def test_sanitize_freeform_text_handles_multiword_and_quoted_secrets(self):
        from internal_service.observability import sanitize_freeform_text

        text = sanitize_freeform_text(
            'Authorization: Bearer abc.def.ghi, {"password": "hunter2", "safe": "ok"}'
        )
        self.assertNotIn("abc.def.ghi", text)
        self.assertNotIn("hunter2", text)
        self.assertIn("[REDACTED]", text)
        self.assertIn('"safe": "ok"', text)

    def test_json_formatter_sanitizes_dict_style_message_args(self):
        from internal_service.observability import JsonFormatter

        record = logging.LogRecord(
            name="cpmis.internal.api",
            level=logging.WARNING,
            pathname=__file__,
            lineno=1,
            msg="payload %s",
            args=({"password": "hunter2", "email": "a@b.com", "status": "queued"},),
            exc_info=None,
        )
        entry = json.loads(JsonFormatter().format(record))
        dumped = json.dumps(entry)
        self.assertNotIn("hunter2", dumped)
        self.assertNotIn("a@b.com", dumped)
        self.assertIn("[REDACTED]", entry["message"])
        self.assertIn("queued", entry["message"])

    def test_json_formatter_sanitizes_third_party_messages_and_extra_fields(self):
        from internal_service.observability import JsonFormatter

        record = logging.LogRecord(
            name="pymongo.connection",
            level=logging.ERROR,
            pathname=__file__,
            lineno=1,
            msg="connection failed: %s token=%s",
            args=(
                "mongodb://admin:supersecret@mongo:27017/db?authSource=admin",
                "abc123",
            ),
            exc_info=None,
        )
        record.password = "hunter2"
        record.context = {"email": "a@b.com", "attempt": 2}
        entry = json.loads(JsonFormatter().format(record))
        dumped = json.dumps(entry)
        for secret in ("supersecret", "admin:supersecret", "abc123", "hunter2", "a@b.com", "authSource"):
            self.assertNotIn(secret, dumped)
        self.assertEqual(entry["event"], "pymongo.connection")
        self.assertEqual(entry["meta"]["password"], "[REDACTED]")
        self.assertEqual(entry["meta"]["context"]["email"], "[REDACTED]")
        self.assertEqual(entry["meta"]["context"]["attempt"], 2)

    def test_configure_json_logging_routes_third_party_handlers(self):
        from internal_service.observability import JsonFormatter, configure_json_logging

        root = logging.getLogger()
        third = logging.getLogger("thirdparty.test.bypass")
        access = logging.getLogger("uvicorn.access")
        saved_root_handlers = root.handlers[:]
        saved_root_level = root.level
        saved_third = (third.handlers[:], third.propagate, third.disabled)
        saved_access = (access.handlers[:], access.propagate, access.disabled)
        bypass = logging.StreamHandler(io.StringIO())
        bypass.setFormatter(logging.Formatter("%(message)s"))
        third.handlers = [bypass]
        third.propagate = False
        access.handlers = [logging.StreamHandler(io.StringIO())]
        access.propagate = False
        access.disabled = False
        try:
            configure_json_logging("cpmis-internal")
            self.assertEqual(third.handlers, [])
            self.assertTrue(third.propagate)
            self.assertEqual(access.handlers, [])
            self.assertFalse(access.propagate)
            self.assertTrue(access.disabled)
            self.assertTrue(any(isinstance(h.formatter, JsonFormatter) for h in root.handlers))
        finally:
            root.handlers = saved_root_handlers
            root.setLevel(saved_root_level)
            third.handlers, third.propagate, third.disabled = saved_third
            access.handlers, access.propagate, access.disabled = saved_access

    def test_json_formatter_redacts_exception_message_and_stack(self):
        from internal_service.observability import JsonFormatter

        secret_uri = "mongodb://admin:supersecret@mongo:27017/db"
        try:
            try:
                raise RuntimeError(f"nested token=abc123 uri={secret_uri}")
            except RuntimeError as inner:
                raise ValueError(f"top failure api_key=myapikey {secret_uri}") from inner
        except ValueError:
            exc_info = sys.exc_info()

        record = logging.LogRecord(
            name="cpmis.internal.worker",
            level=logging.ERROR,
            pathname=__file__,
            lineno=1,
            msg="job.failed",
            args=(),
            exc_info=exc_info,
        )
        record.event = "job.failed"
        with mock.patch("internal_service.observability.config.IS_PRODUCTION", False):
            line = JsonFormatter().format(record)
        entry = json.loads(line)
        dumped = json.dumps(entry)
        self.assertNotIn("supersecret", dumped)
        self.assertNotIn("admin:supersecret", dumped)
        self.assertNotIn("mongodb://admin:supersecret@", dumped)
        self.assertNotIn("myapikey", dumped)
        self.assertNotIn("abc123", dumped)
        self.assertIn("[REDACTED]", dumped)
        # stack is included in non-prod but must be redacted
        self.assertIn("stack", entry["error"])
        self.assertNotIn("supersecret", entry["error"]["stack"])

        with mock.patch("internal_service.observability.config.IS_PRODUCTION", True):
            line_prod = JsonFormatter().format(record)
        entry_prod = json.loads(line_prod)
        dumped_prod = json.dumps(entry_prod)
        self.assertNotIn("supersecret", dumped_prod)
        self.assertNotIn("admin:supersecret", dumped_prod)
        self.assertNotIn("myapikey", dumped_prod)
        self.assertNotIn("abc123", dumped_prod)
        self.assertNotIn("stack", entry_prod["error"])


class HealthReadinessTests(unittest.TestCase):
    def _import_main(self):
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

    def test_ready_reports_not_ready_when_mongo_unavailable(self):
        try:
            main = self._import_main()
        except Exception as e:
            self.skipTest(f"main import unavailable in this env: {e}")

        async def run():
            with mock.patch.object(main.mongo, "client", None), \
                 mock.patch.object(main, "coordinator", object()), \
                 mock.patch.object(main, "jobs", object()):
                resp = Response()
                body = await main.ready(resp)
                return resp.status_code, body

        status_code, body = asyncio.run(run())
        self.assertEqual(status_code, 503)
        self.assertFalse(body["ok"])
        self.assertEqual(body["dependencies"]["mongodb"], "disconnected")

    def test_ready_reports_ready_and_worker_counts_without_leaking_infrastructure(self):
        try:
            main = self._import_main()
        except Exception as e:
            self.skipTest(f"main import unavailable in this env: {e}")

        async def run():
            client = mock.Mock()
            client.admin.command = mock.AsyncMock(return_value={"ok": 1})
            coordinator = mock.Mock()
            coordinator.list_workers = mock.AsyncMock(
                return_value=[{"status": "online"}, {"status": "offline"}, {"status": "online"}]
            )
            with mock.patch.object(main.mongo, "client", client), \
                 mock.patch.object(main, "coordinator", coordinator), \
                 mock.patch.object(main, "jobs", object()):
                resp = Response()
                body = await main.ready(resp)
                return resp.status_code, body

        status_code, body = asyncio.run(run())
        self.assertEqual(status_code, 200)
        self.assertTrue(body["ok"])
        self.assertEqual(body["status"], "ready")
        self.assertEqual(body["dependencies"]["mongodb"], "connected")
        self.assertEqual(body["workers"], {"registered": 3, "online": 2})
        dumped = json.dumps(body)
        self.assertNotIn("mongodb://", dumped.lower())
        self.assertNotIn("password", dumped.lower())

    def test_health_is_liveness_even_when_mongo_unavailable(self):
        try:
            main = self._import_main()
        except Exception as e:
            self.skipTest(f"main import unavailable in this env: {e}")

        async def run():
            # No mongo client and no dependency probe should be required.
            with mock.patch.object(main.mongo, "client", None):
                return await main.health()

        body = asyncio.run(run())
        self.assertTrue(body["ok"])
        self.assertEqual(body["status"], "alive")
        # Liveness is process-only: no dependency status required.
        self.assertNotIn("dependencies", body)


class JobFailureLoggingTests(unittest.TestCase):
    def test_fail_job_logs_retry_decision_without_payload_secrets(self):
        # Import main with motor/db deps stubbed so test runs in minimal envs.
        stub_motor = mock.MagicMock()
        sys.modules.setdefault("motor", stub_motor)
        sys.modules.setdefault("motor.motor_asyncio", stub_motor)
        # stub heavy deps only if not already importable
        for mod in ("internal_service.coordinator", "internal_service.db", "internal_service.jobs"):
            if mod not in sys.modules:
                try:
                    __import__(mod)
                except Exception:
                    sys.modules[mod] = mock.MagicMock()
        if "internal_service.main" in sys.modules:
            main = sys.modules["internal_service.main"]
        else:
            try:
                from internal_service import main  # type: ignore
            except Exception:
                # fallback: minimal local check using observability logger directly
                from internal_service.observability import JsonFormatter
                stream = io.StringIO()
                handler = logging.StreamHandler(stream)
                handler.setFormatter(JsonFormatter())
                log = logging.getLogger("cpmis.internal.api.test")
                log.handlers = [handler]
                log.setLevel(logging.INFO)
                from internal_service.observability import log_event
                log_event(log, logging.WARNING, "job.failed", jobId="job_123", jobType="report.monthly-progress", workerId="wrk_1", attempt=2, fencingToken=7, status="retry_scheduled", retryDecision="scheduled")
                line = json.loads(stream.getvalue().strip().splitlines()[-1])
                self.assertEqual(line["meta"]["retryDecision"], "scheduled")
                return

        async def run():
            fake_store = mock.Mock()
            fake_store.fail_job = mock.AsyncMock(return_value={
                "ok": True,
                "status": "retry_scheduled",
                "job": {
                    "jobId": "job_123",
                    "type": "report.monthly-progress",
                    "attempt": 2,
                    "fencingToken": 7,
                    "status": "retry_scheduled",
                    "nextRunAt": "2026-01-01T00:00:00Z",
                },
            })
            resp = Response()
            payload = main.FailJobRequest(
                workerId="wrk_1",
                error={"code": "boom", "message": "failed"},
                retryable=True,
                retryDelaySeconds=15,
                fencingToken=7,
            )
            with mock.patch.object(main, "get_jobs", return_value=fake_store):
                stream = io.StringIO()
                handler = logging.StreamHandler(stream)
                handler.setFormatter(__import__("internal_service.observability", fromlist=["JsonFormatter"]).JsonFormatter())
                log = logging.getLogger("cpmis.internal.api")
                old = log.handlers[:]
                old_level = log.level
                log.handlers = [handler]
                log.setLevel(logging.INFO)
                try:
                    body = await main.fail_job("job_123", payload, resp, None)
                finally:
                    log.handlers = old
                    log.level = old_level
            return body, stream.getvalue()

        body, logs = asyncio.run(run())
        self.assertTrue(body["ok"])
        self.assertEqual(body["status"], "retry_scheduled")
        dumped = json.dumps(body).lower()
        self.assertNotIn("password", dumped)
        self.assertNotIn("authorization", dumped)
        lines = [json.loads(l) for l in logs.splitlines() if l.strip()]
        fail_logs = [l for l in lines if l.get("event") == "job.failed"]
        self.assertTrue(fail_logs)
        entry = fail_logs[-1]
        self.assertEqual(entry["jobId"], "job_123")
        self.assertEqual(entry["jobType"], "report.monthly-progress")
        self.assertEqual(entry["workerId"], "wrk_1")
        meta = entry.get("meta", {})
        # attempt/fencingToken/status are promoted to top-level by the formatter; accept either location.
        self.assertEqual(entry.get("attempt", meta.get("attempt")), 2)
        self.assertEqual(entry.get("fencingToken", meta.get("fencingToken")), 7)
        self.assertEqual(meta.get("retryDecision"), "scheduled")
        self.assertEqual(entry.get("status", meta.get("status")), "retry_scheduled")


class JobLifecycleLoggingTests(unittest.TestCase):
    def test_create_claim_and_complete_log_correlation_without_payload_secrets(self):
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

        fake_store = mock.Mock()
        fake_store.create_job = mock.AsyncMock(
            return_value={"ok": True, "job": {"jobId": "job_create", "type": "report.monthly-progress"}}
        )
        fake_store.claim_next_job = mock.AsyncMock(
            return_value={
                "ok": True,
                "job": {
                    "jobId": "job_claim",
                    "type": "report.monthly-progress",
                    "attempt": 2,
                    "fencingToken": 7,
                    "metadata": {"apiRequestId": "req-claim"},
                },
            }
        )
        fake_store.complete_job = mock.AsyncMock(
            return_value={
                "ok": True,
                "job": {
                    "jobId": "job_complete",
                    "type": "report.monthly-progress",
                    "attempt": 2,
                    "fencingToken": 7,
                    "status": "succeeded",
                    "metadata": {"requestId": "req-complete"},
                },
            }
        )

        stream = io.StringIO()
        handler = logging.StreamHandler(stream)
        handler.setFormatter(__import__("internal_service.observability", fromlist=["JsonFormatter"]).JsonFormatter())
        log = logging.getLogger("cpmis.internal.api")
        old_handlers, old_level, old_propagate = log.handlers[:], log.level, log.propagate
        log.handlers = [handler]
        log.setLevel(logging.INFO)
        log.propagate = False
        try:
            async def run():
                project_request = mock.Mock()
                project_request.state.request_id = "req-create"
                create_payload = main.CreateJobRequest(
                    type="report.monthly-progress",
                    payload={"password": "hunter2", "token": "abc123"},
                    idempotencyKey="idem-secret",
                )
                created = await main.create_job(create_payload, project_request, None)

                claim_payload = main.ClaimNextJobRequest(workerId="wrk_1")
                claimed = await main.claim_next_job(claim_payload, None)

                response = Response()
                complete_payload = main.CompleteJobRequest(
                    workerId="wrk_1",
                    result={"password": "hunter2"},
                    fencingToken=7,
                )
                completed = await main.complete_job("job_complete", complete_payload, response, None)
                return created, claimed, completed

            with mock.patch.object(main, "get_jobs", return_value=fake_store):
                created, claimed, completed = asyncio.run(run())
        finally:
            log.handlers, log.level, log.propagate = old_handlers, old_level, old_propagate

        self.assertTrue(created["ok"])
        self.assertTrue(claimed["ok"])
        self.assertTrue(completed["ok"])

        entries = [json.loads(line) for line in stream.getvalue().splitlines() if line.strip()]
        by_event = {}
        for entry in entries:
            by_event.setdefault(entry.get("event"), []).append(entry)

        created_log = by_event["job.created"][-1]
        self.assertEqual(created_log["requestId"], "req-create")
        self.assertEqual(created_log["jobId"], "job_create")
        self.assertEqual(created_log["jobType"], "report.monthly-progress")
        self.assertIs(created_log["meta"]["idempotencyKey"], True)

        claimed_log = by_event["job.claimed"][-1]
        self.assertEqual(claimed_log["requestId"], "req-claim")
        self.assertEqual(claimed_log["jobId"], "job_claim")
        self.assertEqual(claimed_log["workerId"], "wrk_1")
        self.assertEqual(claimed_log["attempt"], 2)
        self.assertEqual(claimed_log["fencingToken"], 7)

        completed_log = by_event["job.completed"][-1]
        self.assertEqual(completed_log["requestId"], "req-complete")
        self.assertEqual(completed_log["jobId"], "job_complete")
        self.assertEqual(completed_log["status"], "succeeded")

        dumped = json.dumps(entries)
        for secret in ("hunter2", "abc123", "idem-secret"):
            self.assertNotIn(secret, dumped)


class WorkerHeartbeatHealthcheckTests(unittest.TestCase):
    def test_worker_runner_touches_heartbeat_file(self):
        # Proves the worker has an explicit heartbeat-file touch mechanism (used by Docker healthcheck).
        from internal_service.worker import WorkerRunner

        with tempfile.TemporaryDirectory() as td:
            path = os.path.join(td, "worker-heartbeat")
            runner = WorkerRunner(heartbeat_file=path)
            self.assertFalse(os.path.exists(path))
            runner._touch_heartbeat_file()
            self.assertTrue(os.path.exists(path))
            from internal_service.healthcheck import check_worker
            with mock.patch.dict(os.environ, {"INTERNAL_WORKER_HEALTH_FILE": path, "INTERNAL_WORKER_HEALTH_MAX_AGE_SECONDS": "90"}, clear=False):
                self.assertEqual(check_worker(), 0)

    def test_worker_healthcheck_fails_when_heartbeat_missing(self):
        from internal_service.healthcheck import check_worker

        with mock.patch.dict(os.environ, {"INTERNAL_WORKER_HEALTH_FILE": r"C:\definitely\missing\heartbeat.txt"}, clear=False):
            rc = check_worker()
        self.assertEqual(rc, 1)

    def test_worker_healthcheck_fails_when_heartbeat_stale(self):
        from internal_service.healthcheck import check_worker

        old = (datetime.now(timezone.utc) - timedelta(seconds=999)).isoformat().replace("+00:00", "Z")
        with tempfile.NamedTemporaryFile("w", delete=False, encoding="utf-8") as fh:
            fh.write(old + "\n")
            name = fh.name
        try:
            # mtime is used by healthcheck; make file old via os.utime
            old_ts = (datetime.now(timezone.utc) - timedelta(seconds=999)).timestamp()
            os.utime(name, (old_ts, old_ts))
            with mock.patch.dict(os.environ, {"INTERNAL_WORKER_HEALTH_FILE": name, "INTERNAL_WORKER_HEALTH_MAX_AGE_SECONDS": "30"}, clear=False):
                rc = check_worker()
            self.assertEqual(rc, 1)
        finally:
            try:
                os.remove(name)
            except OSError:
                pass

    def test_unresponsive_worker_becomes_unhealthy_when_heartbeats_stop(self):
        # Simulates a genuinely unresponsive/stuck worker: no heartbeat file updates happen,
        # so Docker healthcheck fails once max age is exceeded.
        from internal_service.healthcheck import check_worker
        from internal_service.worker import WorkerRunner

        with tempfile.TemporaryDirectory() as td:
            path = os.path.join(td, "worker-heartbeat")
            runner = WorkerRunner(heartbeat_file=path)
            runner._touch_heartbeat_file()
            with mock.patch.dict(os.environ, {"INTERNAL_WORKER_HEALTH_FILE": path, "INTERNAL_WORKER_HEALTH_MAX_AGE_SECONDS": "90"}, clear=False):
                self.assertEqual(check_worker(), 0)
            # Simulate no further heartbeats (stuck handler / blocked loop).
            stale_ts = (datetime.now(timezone.utc) - timedelta(seconds=120)).timestamp()
            os.utime(path, (stale_ts, stale_ts))
            with mock.patch.dict(os.environ, {"INTERNAL_WORKER_HEALTH_FILE": path, "INTERNAL_WORKER_HEALTH_MAX_AGE_SECONDS": "90"}, clear=False):
                self.assertEqual(check_worker(), 1)

    def test_idle_run_once_refreshes_heartbeat_after_successful_coordinator_heartbeat(self):
        from internal_service.healthcheck import check_worker
        from internal_service.worker import WorkerRunner

        with tempfile.TemporaryDirectory() as td:
            path = os.path.join(td, "worker-heartbeat")
            stale_ts = time.time() - 999
            with open(path, "w", encoding="utf-8") as fh:
                fh.write("stale\n")
            os.utime(path, (stale_ts, stale_ts))

            runner = WorkerRunner(heartbeat_file=path)
            runner.coordinator = mock.Mock()
            runner.coordinator.heartbeat = mock.AsyncMock(return_value={"workerId": runner.worker_id})
            runner.jobs = mock.Mock()
            runner.jobs.claim_next_job = mock.AsyncMock(return_value={"ok": True, "job": None})

            processed = asyncio.run(runner.run_once())

            self.assertFalse(processed)
            runner.coordinator.heartbeat.assert_awaited_once()
            self.assertGreater(os.path.getmtime(path), stale_ts + 1)
            with mock.patch.dict(os.environ, {"INTERNAL_WORKER_HEALTH_FILE": path, "INTERNAL_WORKER_HEALTH_MAX_AGE_SECONDS": "90"}, clear=False):
                self.assertEqual(check_worker(), 0)

    def test_idle_run_once_does_not_refresh_heartbeat_when_coordinator_heartbeat_fails(self):
        from internal_service.healthcheck import check_worker
        from internal_service.worker import WorkerRunner

        cases = {
            "exception": RuntimeError("mongo unavailable"),
            "worker-not-found": None,
        }
        for name, outcome in cases.items():
            with self.subTest(name=name), tempfile.TemporaryDirectory() as td:
                path = os.path.join(td, "worker-heartbeat")
                stale_ts = time.time() - 999
                with open(path, "w", encoding="utf-8") as fh:
                    fh.write("stale\n")
                os.utime(path, (stale_ts, stale_ts))

                runner = WorkerRunner(heartbeat_file=path)
                runner.coordinator = mock.Mock()
                if isinstance(outcome, Exception):
                    runner.coordinator.heartbeat = mock.AsyncMock(side_effect=outcome)
                else:
                    runner.coordinator.heartbeat = mock.AsyncMock(return_value=outcome)
                runner.jobs = mock.Mock()
                runner.jobs.claim_next_job = mock.AsyncMock(return_value={"ok": True, "job": None})

                processed = asyncio.run(runner.run_once())

                self.assertFalse(processed)
                runner.coordinator.heartbeat.assert_awaited_once()
                # Freshness must not advance on a failed heartbeat; the worker stays stale/unhealthy.
                self.assertAlmostEqual(os.path.getmtime(path), stale_ts, delta=0.01)
                with mock.patch.dict(os.environ, {"INTERNAL_WORKER_HEALTH_FILE": path, "INTERNAL_WORKER_HEALTH_MAX_AGE_SECONDS": "90"}, clear=False):
                    self.assertEqual(check_worker(), 1)

    def test_long_running_job_refreshes_liveness_after_successful_job_heartbeat(self):
        from internal_service.healthcheck import check_worker
        from internal_service.worker import WorkerRunner

        with tempfile.TemporaryDirectory() as td:
            path = os.path.join(td, "worker-heartbeat")
            runner = WorkerRunner(heartbeat_file=path, heartbeat_interval_seconds=1.0)
            runner.coordinator = mock.Mock()
            runner.jobs = mock.Mock()
            runner.jobs.heartbeat_job = mock.AsyncMock(
                return_value={"ok": True, "job": {"jobId": "job_long"}}
            )
            runner.jobs.complete_job = mock.AsyncMock(
                return_value={"ok": True, "job": {"jobId": "job_long", "status": "succeeded"}}
            )
            runner.registry = mock.Mock()

            async def handler(_job, _ctx):
                await asyncio.sleep(1.2)
                return {"done": True}

            runner.registry.get = mock.Mock(return_value=handler)
            touch = mock.Mock(wraps=runner._touch_heartbeat_file)
            runner._touch_heartbeat_file = touch

            job = {
                "jobId": "job_long",
                "type": "report.monthly-progress",
                "attempt": 1,
                "fencingToken": 3,
                "metadata": {"requestId": "req-long"},
            }
            asyncio.run(runner._process_claimed_job(job))

            # One touch at job start, plus at least one after a successful job heartbeat.
            runner.jobs.heartbeat_job.assert_awaited()
            self.assertGreaterEqual(touch.call_count, 2)
            runner.jobs.complete_job.assert_awaited_once()
            with mock.patch.dict(
                os.environ,
                {"INTERNAL_WORKER_HEALTH_FILE": path, "INTERNAL_WORKER_HEALTH_MAX_AGE_SECONDS": "90"},
                clear=False,
            ):
                self.assertEqual(check_worker(), 0)

    def test_long_running_job_does_not_refresh_liveness_when_job_heartbeat_is_rejected(self):
        from internal_service.worker import WorkerRunner

        with tempfile.TemporaryDirectory() as td:
            path = os.path.join(td, "worker-heartbeat")
            runner = WorkerRunner(heartbeat_file=path, heartbeat_interval_seconds=1.0)
            runner.coordinator = mock.Mock()
            runner.jobs = mock.Mock()
            runner.jobs.heartbeat_job = mock.AsyncMock(
                return_value={"ok": False, "error": "job-not-owned"}
            )
            runner.jobs.complete_job = mock.AsyncMock(
                return_value={"ok": True, "job": {"jobId": "job_stuck", "status": "succeeded"}}
            )
            runner.registry = mock.Mock()

            async def handler(_job, _ctx):
                await asyncio.sleep(1.2)
                return {"done": True}

            runner.registry.get = mock.Mock(return_value=handler)
            touch = mock.Mock(wraps=runner._touch_heartbeat_file)
            runner._touch_heartbeat_file = touch

            job = {
                "jobId": "job_stuck",
                "type": "report.monthly-progress",
                "attempt": 1,
                "fencingToken": 3,
                "metadata": {"requestId": "req-stuck"},
            }
            asyncio.run(runner._process_claimed_job(job))

            runner.jobs.heartbeat_job.assert_awaited()
            # Only the job-start touch is allowed; a rejected heartbeat must not extend liveness.
            self.assertEqual(touch.call_count, 1)
            runner.jobs.complete_job.assert_awaited_once()

    def test_worker_healthcheck_passes_when_heartbeat_fresh(self):
        from internal_service.healthcheck import check_worker

        now = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
        with tempfile.NamedTemporaryFile("w", delete=False, encoding="utf-8") as fh:
            fh.write(now + "\n")
            name = fh.name
        try:
            with mock.patch.dict(os.environ, {"INTERNAL_WORKER_HEALTH_FILE": name, "INTERNAL_WORKER_HEALTH_MAX_AGE_SECONDS": "90"}, clear=False):
                rc = check_worker()
            self.assertEqual(rc, 0)
        finally:
            try:
                os.remove(name)
            except OSError:
                pass


if __name__ == "__main__":
    unittest.main()
