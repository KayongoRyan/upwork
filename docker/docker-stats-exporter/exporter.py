#!/usr/bin/env python3
"""Read-only Docker container resource exporter for Prometheus.

Uses `docker stats`/`docker inspect` via the Docker socket (read-only mount).
Exposes container CPU/memory/network/block/PIDs/restart/OOM metrics.
No writes, no container control operations.
"""
from __future__ import annotations

import json
import os
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

PORT = int(os.environ.get("EXPORTER_PORT", "9487"))
INTERVAL = float(os.environ.get("EXPORTER_INTERVAL_SECONDS", "15"))
DOCKER = os.environ.get("DOCKER_BIN", "docker")
# Allowlist by name prefix to keep cardinality bounded to CPMIS stack by default.
NAME_PREFIX = os.environ.get("CONTAINER_NAME_PREFIX", "cpmis-")


def _run(args: list[str], timeout: int = 20) -> str:
    p = subprocess.run(args, capture_output=True, text=True, timeout=timeout, check=False)
    if p.returncode != 0:
        raise RuntimeError((p.stderr or p.stdout or "docker command failed").strip()[:500])
    return p.stdout


def _parse_percent(s: str) -> float:
    return float(s.strip().replace("%", "") or 0.0)


def _parse_bytes(s: str) -> float:
    s = s.strip()
    if not s or s == "--":
        return 0.0
    units = {
        "B": 1,
        "KB": 1000,
        "MB": 1000**2,
        "GB": 1000**3,
        "TB": 1000**4,
        "KIB": 1024,
        "MIB": 1024**2,
        "GIB": 1024**3,
        "TIB": 1024**4,
    }
    # formats like "35.6MiB / 7.653GiB" handled by caller
    num = ""
    unit = ""
    for i, ch in enumerate(s):
        if ch.isdigit() or ch in ".-":
            num += ch
        else:
            unit = s[i:].strip()
            break
    if not num:
        return 0.0
    unit = unit.upper()
    mult = units.get(unit, 1)
    return float(num) * mult


def _parse_io_pair(s: str) -> tuple[float, float]:
    # "1.2MB / 3.4MB"
    parts = s.split("/")
    if len(parts) != 2:
        return 0.0, 0.0
    return _parse_bytes(parts[0]), _parse_bytes(parts[1])


def _parse_pids(s: str) -> float:
    s = s.strip()
    if not s or s == "--":
        return 0.0
    # "12" or "12 / 128"
    return float(s.split("/")[0].strip() or 0.0)


def collect() -> str:
    lines: list[str] = []
    def add(name: str, typ: str, help_text: str) -> None:
        lines.append(f"# HELP {name} {help_text}")
        lines.append(f"# TYPE {name} {typ}")
    def sample(name: str, labels: dict[str, str], value: float) -> None:
        lab = ",".join(f'{k}="{v}"' for k, v in labels.items())
        lines.append(f"{name}{{{lab}}} {value}")

    # Inspect for restart/OOM/health/limits/state.
    inspect = {}
    try:
        ps = _run([DOCKER, "ps", "-a", "--format", "{{.Names}}"], timeout=15)
        names = [n.strip() for n in ps.splitlines() if n.strip().startswith(NAME_PREFIX)]
        if names:
            raw = _run([DOCKER, "inspect", *names], timeout=30)
            for obj in json.loads(raw):
                name = (obj.get("Name") or "").lstrip("/")
                state = obj.get("State") or {}
                hc = obj.get("HostConfig") or {}
                health = ((state.get("Health") or {}).get("Status")) or ""
                inspect[name] = {
                    "running": 1.0 if state.get("Running") else 0.0,
                    "restart_count": float(state.get("RestartCount") or 0),
                    "oom_killed": 1.0 if state.get("OOMKilled") else 0.0,
                    "health_status": health,
                    "mem_limit_bytes": float(hc.get("Memory") or 0),
                    "cpu_limit_nano": float(hc.get("NanoCpus") or 0),
                    "pids_limit": float(hc.get("PidsLimit") or 0),
                }
    except Exception:
        inspect = {}

    # Stats (no-stream).
    stats_rows = []
    try:
        raw = _run([DOCKER, "stats", "--no-stream", "--format", "{{json .}}"], timeout=30)
        for line in raw.splitlines():
            line = line.strip()
            if not line:
                continue
            row = json.loads(line)
            name = row.get("Name", "")
            if not name.startswith(NAME_PREFIX):
                continue
            stats_rows.append(row)
    except Exception:
        stats_rows = []

    # Export inspect-based metrics.
    add("cpmis_container_running", "gauge", "Container running state (1=running).")
    add("cpmis_container_restart_count", "gauge", "Container restart count.")
    add("cpmis_container_oom_killed", "gauge", "Container OOMKilled flag (1=true).")
    add("cpmis_container_health_status", "gauge", "Container health status (1 for reported status label).")
    add("cpmis_container_memory_limit_bytes", "gauge", "Container memory limit in bytes (0=unset).")
    add("cpmis_container_cpu_limit_cores", "gauge", "Container CPU limit in cores (0=unset).")
    add("cpmis_container_pids_limit", "gauge", "Container PID limit (0=unset).")
    for name, info in sorted(inspect.items()):
        labels = {"name": name}
        sample("cpmis_container_running", labels, info["running"])
        sample("cpmis_container_restart_count", labels, info["restart_count"])
        sample("cpmis_container_oom_killed", labels, info["oom_killed"])
        status = info["health_status"] or "none"
        for st in ["healthy", "unhealthy", "starting", "none"]:
            sample("cpmis_container_health_status", {"name": name, "status": st}, 1.0 if st == status else 0.0)
        sample("cpmis_container_memory_limit_bytes", labels, info["mem_limit_bytes"])
        sample("cpmis_container_cpu_limit_cores", labels, info["cpu_limit_nano"] / 1_000_000_000.0)
        sample("cpmis_container_pids_limit", labels, info["pids_limit"])

    # Export stats metrics.
    add("cpmis_container_cpu_percent", "gauge", "Container CPU usage percent from docker stats.")
    add("cpmis_container_memory_usage_bytes", "gauge", "Container memory usage bytes from docker stats.")
    add("cpmis_container_memory_percent", "gauge", "Container memory usage percent from docker stats.")
    add("cpmis_container_network_rx_bytes", "gauge", "Container network RX bytes from docker stats (cumulative as reported).")
    add("cpmis_container_network_tx_bytes", "gauge", "Container network TX bytes from docker stats (cumulative as reported).")
    add("cpmis_container_block_read_bytes", "gauge", "Container block read bytes from docker stats (cumulative as reported).")
    add("cpmis_container_block_write_bytes", "gauge", "Container block write bytes from docker stats (cumulative as reported).")
    add("cpmis_container_pids", "gauge", "Container PIDs from docker stats.")
    for row in stats_rows:
        name = row.get("Name", "")
        labels = {"name": name}
        try:
            sample("cpmis_container_cpu_percent", labels, _parse_percent(row.get("CPUPerc", "0%")))
        except Exception:
            pass
        mem_usage = (row.get("MemUsage") or "0B / 0B").split("/")[0]
        try:
            sample("cpmis_container_memory_usage_bytes", labels, _parse_bytes(mem_usage))
        except Exception:
            pass
        try:
            sample("cpmis_container_memory_percent", labels, _parse_percent(row.get("MemPerc", "0%")))
        except Exception:
            pass
        rx, tx = _parse_io_pair(row.get("NetIO") or "0B / 0B")
        br, bw = _parse_io_pair(row.get("BlockIO") or "0B / 0B")
        sample("cpmis_container_network_rx_bytes", labels, rx)
        sample("cpmis_container_network_tx_bytes", labels, tx)
        sample("cpmis_container_block_read_bytes", labels, br)
        sample("cpmis_container_block_write_bytes", labels, bw)
        sample("cpmis_container_pids", labels, _parse_pids(row.get("PIDs") or "0"))

    lines.append("# HELP cpmis_container_exporter_up Exporter collection status (1=last collection succeeded).")
    lines.append("# TYPE cpmis_container_exporter_up gauge")
    lines.append(f"cpmis_container_exporter_up {1.0 if (inspect or stats_rows) else 0.0}")
    return "\n".join(lines) + "\n"


class State:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.body = "cpmis_container_exporter_up 0\n"
        self.error = "not collected"

    def set(self, body: str, error: str = "") -> None:
        with self.lock:
            self.body = body
            self.error = error

    def get(self) -> str:
        with self.lock:
            return self.body


STATE = State()


def loop() -> None:
    while True:
        try:
            body = collect()
            STATE.set(body, "")
        except Exception as e:
            STATE.set(f"cpmis_container_exporter_up 0\n# error: {str(e)[:200]}\n", str(e))
        time.sleep(INTERVAL)


class Handler(BaseHTTPRequestHandler):
    def do_GET(self) -> None:  # noqa: N802
        if self.path not in ("/metrics", "/healthz", "/"):
            self.send_response(404)
            self.end_headers()
            return
        if self.path == "/healthz":
            body = b"ok\n"
            ctype = "text/plain"
        else:
            body = STATE.get().encode("utf-8")
            ctype = "text/plain; version=0.0.4; charset=utf-8"
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format: str, *args) -> None:  # noqa: A003
        return


if __name__ == "__main__":
    t = threading.Thread(target=loop, daemon=True)
    t.start()
    HTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
