import os
import unittest
from unittest import mock


class ConfigValidationTests(unittest.TestCase):
    def test_validate_runtime_config_allows_development_without_key(self):
        with mock.patch.dict(os.environ, {"NODE_ENV": "development", "INTERNAL_SERVICE_KEY": ""}, clear=False):
            import importlib
            import internal_service.config as cfg
            importlib.reload(cfg)
            cfg.validate_runtime_config()  # should not raise

    def test_validate_runtime_config_rejects_production_without_key(self):
        with mock.patch.dict(os.environ, {"NODE_ENV": "production", "INTERNAL_SERVICE_KEY": ""}, clear=False):
            import importlib
            import internal_service.config as cfg
            importlib.reload(cfg)
            with self.assertRaises(RuntimeError):
                cfg.validate_runtime_config()

    def test_validate_runtime_config_allows_production_with_key(self):
        with mock.patch.dict(os.environ, {"NODE_ENV": "production", "INTERNAL_SERVICE_KEY": "secret"}, clear=False):
            import importlib
            import internal_service.config as cfg
            importlib.reload(cfg)
            cfg.validate_runtime_config()  # should not raise


if __name__ == "__main__":
    unittest.main()
