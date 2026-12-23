FROM docker:27-cli

RUN apk add --no-cache python3

WORKDIR /app
COPY docker/docker-stats-exporter/exporter.py /app/exporter.py

ENV EXPORTER_PORT=9487
ENV EXPORTER_INTERVAL_SECONDS=15
ENV CONTAINER_NAME_PREFIX=cpmis-

EXPOSE 9487
CMD ["python3", "/app/exporter.py"]
