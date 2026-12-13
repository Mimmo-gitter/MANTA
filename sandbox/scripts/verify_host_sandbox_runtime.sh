#!/usr/bin/env bash
# Verify gVisor (runsc) and hardened seccomp fallback on the production host (TASK-409-1).

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SANDBOX_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
SECCOMP_PROFILE="${SANDBOX_DIR}/seccomp/manta-sandbox-seccomp.json"
TEST_IMAGE="${1:-manta-sandbox-python:ci-smoke}"

if [[ ! -f "$SECCOMP_PROFILE" ]]; then
  echo "ERROR: Seccomp profile missing at $SECCOMP_PROFILE" >&2
  exit 1
fi

DOCKER_VER="$(docker version --format '{{.Server.Version}}' 2>/dev/null || echo 'unavailable')"
RUNTIMES_JSON="$(docker info --format '{{json .Runtimes}}' 2>/dev/null || echo '{}')"
RUNSC_PATH="$(command -v runsc || true)"
RUNSC_VERSION="missing"
if [[ -n "$RUNSC_PATH" ]]; then
  RUNSC_VERSION="$("$RUNSC_PATH" --version 2>/dev/null | head -n 1 || echo 'unknown')"
fi

DAEMON_JSON="/etc/docker/daemon.json"
DAEMON_HAS_RUNSC="false"
if [[ -f "$DAEMON_JSON" ]] && grep -q '"runsc"' "$DAEMON_JSON"; then
  DAEMON_HAS_RUNSC="true"
fi

RUNSC_LIVE_OK="false"
SECCOMP_FALLBACK_OK="false"
RECOMMENDED_MODE="unavailable"

# Test live image only if already present locally or pullable by @sha256
if docker image inspect "$TEST_IMAGE" >/dev/null 2>&1; then
  if echo "$RUNTIMES_JSON" | grep -qi '"runsc"'; then
    if docker run --rm --runtime=runsc --network none --read-only \
      --tmpfs /tmp:rw,noexec,nosuid,nodev,size=32m \
      --cap-drop ALL --security-opt no-new-privileges:true --ipc none --user 65534:65534 \
      "$TEST_IMAGE" python -c "print('RUNSC_OK')" >/dev/null 2>&1; then
      RUNSC_LIVE_OK="true"
    fi
  fi

  if docker run --rm --network none --read-only \
    --tmpfs /tmp:rw,noexec,nosuid,nodev,size=32m \
    --cap-drop ALL --security-opt no-new-privileges:true --ipc none --user 65534:65534 \
    --security-opt "seccomp=${SECCOMP_PROFILE}" \
    "$TEST_IMAGE" python -c "print('SECCOMP_OK')" >/dev/null 2>&1; then
    SECCOMP_FALLBACK_OK="true"
  fi
fi

if [[ "$RUNSC_LIVE_OK" == "true" ]]; then
  RECOMMENDED_MODE="runsc (SANDBOX_RUNTIME=runsc, SANDBOX_ALLOW_DOCKER_FALLBACK=false)"
elif [[ "$SECCOMP_FALLBACK_OK" == "true" ]]; then
  RECOMMENDED_MODE="runc+seccomp fallback (SANDBOX_RUNTIME=runsc, SANDBOX_ALLOW_DOCKER_FALLBACK=true, SANDBOX_SECCOMP_PROFILE=/sandbox/seccomp/manta-sandbox-seccomp.json)"
fi

cat <<EOF
{
  "docker_server_version": "${DOCKER_VER}",
  "docker_runtimes": ${RUNTIMES_JSON},
  "runsc_path": "${RUNSC_PATH:-none}",
  "runsc_version": "${RUNSC_VERSION}",
  "daemon_json_has_runsc": ${DAEMON_HAS_RUNSC},
  "seccomp_profile": "${SECCOMP_PROFILE}",
  "runsc_live_test_passed": ${RUNSC_LIVE_OK},
  "seccomp_fallback_live_test_passed": ${SECCOMP_FALLBACK_OK},
  "recommended_mode": "${RECOMMENDED_MODE}"
}
EOF
