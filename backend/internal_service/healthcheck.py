from __future__ import annotations

import os
import sys
import time
import urllib.request


def check_fastapi() -> int:
    port = os.getenv("INTERNAL_SERVICE_PORT", "4010")
    url = f"http://127.0.0.1:{port}/health"
    try:
        req = urllib.request.Request(url, headers={"Accept": "application/json"})
        with urllib.request.urlopen(req, timeout=5) as resp:
            return 0 if 200 <= resp.status < 300 else 1
    except Exception:
        return 1


def check_worker() -> int:
    path = os.getenv("INTERNAL_WORKER_HEALTH_FILE", "").strip()
    if not path:
        # No health file configured; cannot prove liveness beyond process existence.
        # Return unhealthy to avoid false-positive "healthy" worker containers.
        return 1
    try:
        mtime = os.path.getmtime(path)
    except Exception:
        return 1
    max_age = int(os.getenv("INTERNAL_WORKER_HEALTH_MAX_AGE_SECONDS", "90"))
    return 0 if (time.time() - mtime) <= max_age else 1


def main() -> int:
    mode = os.getenv("INTERNAL_SERVICE_HEALTHCHECK_MODE", "fastapi").strip().lower()
    if mode == "worker":
        return check_worker()
    return check_fastapi()


if __name__ == "__main__":
    sys.exit(main())
