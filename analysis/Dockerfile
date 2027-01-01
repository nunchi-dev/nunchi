# The analysis worker (docs/worker.md). The build context is this directory:
#
#   docker build -t nunchi-analysis-worker analysis
#
# The package has no dependencies, so the image is Python and its source: nothing is installed. A copy
# of the dataset in PostgreSQL needs psycopg (LGPL-3.0), the one thing installed with
# --build-arg POSTGRES=1, by the hashes in docker/postgres.txt.
FROM python:3.14-alpine
ARG POSTGRES=

# Compiled at build time, since the user below cannot write to it.
COPY src/nunchi_analysis /opt/nunchi/nunchi_analysis
COPY docker/postgres.txt /tmp/postgres.txt
RUN if [ -n "$POSTGRES" ]; then \
        pip install --no-cache-dir --require-hashes --only-binary=:all: -r /tmp/postgres.txt; \
    fi \
    && rm /tmp/postgres.txt \
    && python -m compileall -q /opt/nunchi/nunchi_analysis \
    && addgroup -S -g 65532 nunchi \
    && adduser -S -D -H -u 65532 -G nunchi -s /sbin/nologin nunchi \
    && install -d -o nunchi -g nunchi -m 0700 /var/lib/nunchi-analysis

ENV PYTHONPATH=/opt/nunchi \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONSAFEPATH=1 \
    PYTHONUNBUFFERED=1

LABEL org.opencontainers.image.title="nunchi-analysis-worker" \
      org.opencontainers.image.description="Analyses the bundles of a Nunchi capture server" \
      org.opencontainers.image.source="https://github.com/nunchi-dev/nunchi" \
      org.opencontainers.image.licenses="Apache-2.0"

# For --state-dir /var/lib/nunchi-analysis, with a volume there.
USER 65532:65532
WORKDIR /var/lib/nunchi-analysis
ENTRYPOINT ["python", "-m", "nunchi_analysis.worker"]
