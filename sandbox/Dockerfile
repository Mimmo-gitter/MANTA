# Hardened Ephemeral Sandbox Image (TASK-409-1 / US-48)
# Pinned base digest: docker.io/library/python:3.12-slim
FROM python:3.12-slim@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016 AS builder

ARG FETCH_LIVE_OSV_DB=false

WORKDIR /build

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

RUN python -m venv /opt/sandbox-venv
ENV PATH="/opt/sandbox-venv/bin:$PATH"

COPY requirements-sandbox.txt ./requirements-sandbox.txt
RUN pip install --no-cache-dir -r requirements-sandbox.txt \
    && python -m compileall -q /opt/sandbox-venv \
    && rm -rf /root/.cache

COPY cve-db/osv-seed.json ./cve-db/osv-seed.json
COPY scripts/build_offline_cve_db.py ./scripts/build_offline_cve_db.py
COPY scripts/offline_cve_check.py /opt/sandbox-venv/bin/manta-offline-cve-check

RUN chmod 0755 /opt/sandbox-venv/bin/manta-offline-cve-check \
    && if [ "$FETCH_LIVE_OSV_DB" = "true" ]; then \
         python ./scripts/build_offline_cve_db.py --seed ./cve-db/osv-seed.json --output-dir /opt/cve-db --fetch-live; \
       else \
         python ./scripts/build_offline_cve_db.py --seed ./cve-db/osv-seed.json --output-dir /opt/cve-db; \
       fi \
    && chmod -R a+rX,go-w /opt/sandbox-venv /opt/cve-db

FROM python:3.12-slim@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016 AS runtime

COPY --from=builder /opt/sandbox-venv /opt/sandbox-venv
COPY --from=builder /opt/cve-db /opt/cve-db

# Harden rootfs: strip SUID/SGID binaries, prepare read-only /workspace mountpoint,
# and verify read-only/non-root permissions on toolchains and offline CVE DB.
RUN chmod -R a+rX,go-w /opt/sandbox-venv /opt/cve-db \
    && find / -xdev -perm /6000 -type f -exec chmod a-s {} + || true \
    && mkdir -p /workspace \
    && chmod 0555 /workspace

ENV PATH="/opt/sandbox-venv/bin:/usr/local/bin:/usr/bin:/bin" \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    HOME=/tmp \
    TMPDIR=/tmp \
    XDG_CACHE_HOME=/tmp/.cache \
    RUFF_CACHE_DIR=/tmp/.ruff_cache \
    MYPY_CACHE_DIR=/tmp/.mypy_cache \
    COVERAGE_FILE=/tmp/.coverage \
    PYTEST_ADDOPTS="-o cache_dir=/tmp/.pytest_cache" \
    MANTA_OFFLINE_CVE_DB_PATH=/opt/cve-db/osv-pypi.json \
    MANTA_OFFLINE_CVE_MANIFEST_PATH=/opt/cve-db/manifest.json

WORKDIR /tmp
USER 65534:65534

CMD ["python", "--version"]
