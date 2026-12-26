import asyncio
import sys
import unittest
from unittest import mock

# motor is only needed for imports/annotations in worker/coordinator; existing
# internal_service tests stub it when unavailable so no new dependency is required.
if "motor" not in sys.modules:
    try:
        import motor  # noqa: F401
    except ImportError:
        stub_motor = mock.MagicMock()
        sys.modules["motor"] = stub_motor
        sys.modules["motor.motor_asyncio"] = stub_motor

from internal_service.metrics import OUTCOME_COMPLETED, OUTCOME_FAILED
from internal_service.processing.registry import HandlerRegistry
from internal_service.worker import WorkerRunner

BUILTIN_JOB_TYPES = {
    "internal.echo",
    "boq.parse",
    "report.monthly-progress",
    "report.project-workbook",
    "analytics.project",
    "analytics.predictive",
}


class _StopMain(Exception):
    pass


class WorkerRegistryTests(unittest.TestCase):
    def test_default_worker_runner_registers_all_builtin_job_types(self):
        runner = WorkerRunner()
        self.assertEqual(set(runner.registry.types()), BUILTIN_JOB_TYPES)
        for job_type in BUILTIN_JOB_TYPES:
            self.assertIsNotNone(runner.registry.get(job_type))

    def test_injected_registry_is_preserved(self):
        async def custom_handler(_job, _ctx):
            return {}

        custom = HandlerRegistry()
        custom.register("custom.type", custom_handler)
        runner = WorkerRunner(registry=custom)
        self.assertIs(runner.registry, custom)
        self.assertEqual(runner.registry.types(), ["custom.type"])

        # Explicit nil-check must not be replaced by truthiness: a falsy-but-not-None
        # injected registry is still preserved.
        class FalsyRegistry(HandlerRegistry):
            def __bool__(self):
                return False

        falsy = FalsyRegistry()
        self.assertFalse(bool(falsy))
        self.assertIs(WorkerRunner(registry=falsy).registry, falsy)

    def test_internal_echo_job_completes_successfully(self):
        jobs = mock.Mock()
        jobs.complete_job = mock.AsyncMock(return_value={"ok": True, "status": "succeeded"})
        jobs.fail_job = mock.AsyncMock()
        runner = WorkerRunner(
            db_manager=mock.Mock(),
            job_store=jobs,
            worker_id="wrk_test",
            worker_name="wrk_test",
        )
        job = {
            "jobId": "job_echo",
            "type": "internal.echo",
            "payload": {"hello": "world"},
            "attempt": 1,
            "fencingToken": 1,
            "metadata": {"requestId": "req-echo"},
        }
        with mock.patch("internal_service.worker.record_worker_job") as record:
            asyncio.run(runner._process_claimed_job(job))

        jobs.complete_job.assert_awaited_once()
        args, kwargs = jobs.complete_job.call_args
        self.assertEqual(args[0], "job_echo")
        self.assertEqual(kwargs["result"]["echo"], {"hello": "world"})
        self.assertEqual(kwargs["result"]["jobId"], "job_echo")
        self.assertEqual(kwargs["result"]["type"], "internal.echo")
        self.assertEqual(kwargs["result"]["workerId"], "wrk_test")
        jobs.fail_job.assert_not_called()
        record.assert_called_once()
        self.assertEqual(record.call_args.kwargs["job_type"], "internal.echo")
        self.assertEqual(record.call_args.kwargs["outcome"], OUTCOME_COMPLETED)

    def test_unknown_job_type_remains_non_retryable_unsupported(self):
        jobs = mock.Mock()
        jobs.fail_job = mock.AsyncMock(return_value={"ok": True, "status": "dead_letter"})
        jobs.complete_job = mock.AsyncMock()
        runner = WorkerRunner(
            db_manager=mock.Mock(),
            job_store=jobs,
            worker_id="wrk_test",
            worker_name="wrk_test",
        )
        job = {
            "jobId": "job_unknown",
            "type": "some.unknown.type",
            "attempt": 1,
            "fencingToken": 1,
            "metadata": {"requestId": "req-unknown"},
        }
        with mock.patch("internal_service.worker.record_worker_job") as record:
            asyncio.run(runner._process_claimed_job(job))

        jobs.fail_job.assert_awaited_once()
        _, kwargs = jobs.fail_job.call_args
        self.assertEqual(kwargs["error"]["code"], "unsupported-job-type")
        self.assertIn("some.unknown.type", kwargs["error"]["message"])
        self.assertIs(kwargs["retryable"], False)
        jobs.complete_job.assert_not_called()
        record.assert_called_once_with(
            job_type="some.unknown.type",
            outcome=OUTCOME_FAILED,
            duration_seconds=mock.ANY,
        )

    def test_main_startup_wiring_does_not_create_empty_registry(self):
        from internal_service import worker as worker_module

        created = []
        real_cls = worker_module.WorkerRunner

        def capture(*args, **kwargs):
            instance = real_cls(*args, **kwargs)
            created.append(instance)
            return instance

        loop = mock.Mock()
        with (
            mock.patch.object(worker_module, "WorkerRunner", side_effect=capture),
            mock.patch.object(worker_module, "start_metrics_server", return_value=True),
            mock.patch("asyncio.get_running_loop", return_value=loop),
            mock.patch("asyncio.create_task", side_effect=_StopMain),
        ):
            with self.assertRaises(_StopMain):
                asyncio.run(worker_module.main())

        self.assertEqual(len(created), 1)
        self.assertTrue(BUILTIN_JOB_TYPES.issubset(set(created[0].registry.types())))


if __name__ == "__main__":
    unittest.main()
