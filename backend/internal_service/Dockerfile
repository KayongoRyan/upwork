# syntax=docker/dockerfile:1

# -----------------------------------------------------------------------------
# Builder: install Python dependencies
# -----------------------------------------------------------------------------
FROM python:3.12-slim AS builder
WORKDIR /build

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

COPY backend/requirements.txt ./requirements.txt
RUN python -m venv /opt/venv \
    && /opt/venv/bin/pip install --no-cache-dir --upgrade pip \
    && /opt/venv/bin/pip install --no-cache-dir -r requirements.txt

# -----------------------------------------------------------------------------
# Runtime: FastAPI service or worker (same image, different command)
# -----------------------------------------------------------------------------
FROM python:3.12-slim AS runner
WORKDIR /app/backend

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PATH="/opt/venv/bin:$PATH" \
    INTERNAL_SERVICE_HOST=0.0.0.0 \
    INTERNAL_SERVICE_PORT=4010 \
    INTERNAL_SERVICE_MONGODB_DB=vertexa_internal \
    INTERNAL_SERVICE_HEALTHCHECK_MODE=fastapi

# Non-root runtime user
RUN addgroup --system app && adduser --system --ingroup app --home /home/app app

COPY --from=builder /opt/venv /opt/venv
COPY --chown=app:app backend/internal_service ./internal_service

USER app

# Internal service port (do not publish publicly; internal Docker network only)
EXPOSE 4010

# Liveness healthcheck (FastAPI default). For worker containers override with:
#   --health-cmd "INTERNAL_SERVICE_HEALTHCHECK_MODE=worker INTERNAL_WORKER_HEALTH_FILE=/tmp/worker-heartbeat python -m internal_service.healthcheck"
# or set equivalent env/healthcheck in compose.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["python", "-m", "internal_service.healthcheck"]

# Default: FastAPI internal service. Worker uses same image with command override:
# python -m internal_service.worker
CMD ["python", "-m", "uvicorn", "internal_service.main:app", "--host", "0.0.0.0", "--port", "4010"]
