#!/usr/bin/env bash
# Build, confine-test, and immutably pin the MANTA sandbox image (@sha256:<64hex>).
# Usage:
#   bash sandbox/scripts/build_and_pin.sh --local
#   bash sandbox/scripts/build_and_pin.sh --push --repo ghcr.io/mimmo-gitter/manta-sandbox-python --tag <git-sha>

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SANDBOX_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd "${SANDBOX_DIR}/.." && pwd)"
SECCOMP_PROFILE="${SANDBOX_DIR}/seccomp/manta-sandbox-seccomp.json"

MODE="local"
IMAGE_REPO="ghcr.io/mimmo-gitter/manta-sandbox-python"
IMAGE_TAG="local-dev"
FETCH_LIVE_OSV_DB="${FETCH_LIVE_OSV_DB:-false}"
WRITE_DIGEST_FILE="${SANDBOX_DIR}/IMAGE_DIGEST"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --local)
      MODE="local"
      shift
      ;;
    --push)
      MODE="push"
      shift
      ;;
    --repo)
      IMAGE_REPO="$2"
      shift 2
      ;;
    --tag)
      IMAGE_TAG="$2"
      shift 2
      ;;
    --fetch-live-osv)
      FETCH_LIVE_OSV_DB="true"
      shift
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

if [[ ! -f "$SECCOMP_PROFILE" ]]; then
  echo "ERROR: Seccomp profile not found at $SECCOMP_PROFILE" >&2
  exit 1
fi

run_confined_smoke() {
  local image_ref="$1"
  local seccomp_arg="$SECCOMP_PROFILE"
  if command -v cygpath >/dev/null 2>&1; then
    seccomp_arg="$(cygpath -m "$SECCOMP_PROFILE")"
  fi

  local extra_runtime=()
  if docker info --format '{{json .Runtimes}}' 2>/dev/null | grep -qi '"runsc"'; then
    echo "Detected gVisor runsc runtime; testing under --runtime=runsc"
    extra_runtime=(--runtime runsc)
  else
    echo "gVisor runsc not present locally; testing under hardened runc + seccomp"
    extra_runtime=(--security-opt "seccomp=${seccomp_arg}")
  fi

  docker run --rm --init \
    --network none \
    --read-only \
    --tmpfs /tmp:rw,noexec,nosuid,nodev,size=128m \
    --cap-drop ALL \
    --security-opt no-new-privileges:true \
    --ipc none \
    --user 65534:65534 \
    --pids-limit 128 \
    --memory 512m \
    --memory-swap 512m \
    --cpus 1.0 \
    "${extra_runtime[@]}" \
    "$image_ref" \
    sh -c '
      set -eu
      test "$(id -u)" = "65534"
      test "$(id -g)" = "65534"
      ruff --version
      mypy --version
      pytest --version
      coverage --version
      bandit --version
      cat > /tmp/sample.py <<PY
def add(a: int, b: int) -> int:
    return a + b
PY
      cat > /tmp/test_sample.py <<PY
from sample import add

def test_add() -> None:
    assert add(2, 3) == 5
PY
      ruff check /tmp/sample.py /tmp/test_sample.py
      mypy --cache-dir /tmp/.mypy_cache /tmp/sample.py /tmp/test_sample.py
      bandit -q /tmp/sample.py
      PYTHONPATH=/tmp pytest -q /tmp/test_sample.py
      PYTHONPATH=/tmp coverage run -m pytest -q /tmp/test_sample.py
      manta-offline-cve-check --package urllib3 | grep -q "advisories"
      python -c "
import json, os, socket
manifest = json.load(open(os.environ[\"MANTA_OFFLINE_CVE_MANIFEST_PATH\"]))
assert manifest[\"advisory_count\"] >= 1, manifest
ro_ok = False
try:
    open(\"/rootfs_escape\", \"w\").write(\"x\")
except OSError:
    ro_ok = True
net_ok = False
try:
    socket.create_connection((\"1.1.1.1\", 443), timeout=1)
except OSError:
    net_ok = True
assert ro_ok and net_ok, (ro_ok, net_ok)
print(\"SANDBOX_SMOKE_OK\")
"
    '
}

if [[ "$MODE" == "local" ]]; then
  LOCAL_REF="manta-sandbox-python:ci-smoke"
  docker build \
    --file "${SANDBOX_DIR}/Dockerfile" \
    --build-arg "FETCH_LIVE_OSV_DB=${FETCH_LIVE_OSV_DB}" \
    --tag "$LOCAL_REF" \
    "$SANDBOX_DIR"
  run_confined_smoke "$LOCAL_REF"
  echo "Local hardened sandbox build & confinement smoke PASSED."
  exit 0
fi

if [[ "$IMAGE_TAG" == "latest" ]]; then
  echo "ERROR: Refusing mutable ':latest' tag for immutable @sha256 pin generation." >&2
  exit 2
fi

META_FILE="$(mktemp)"
trap 'rm -f "$META_FILE"' EXIT

docker buildx build \
  --platform linux/amd64 \
  --file "${SANDBOX_DIR}/Dockerfile" \
  --build-arg "FETCH_LIVE_OSV_DB=${FETCH_LIVE_OSV_DB}" \
  --tag "${IMAGE_REPO}:${IMAGE_TAG}" \
  --metadata-file "$META_FILE" \
  --push \
  "$SANDBOX_DIR"

DIGEST="$(python3 -c "import json; d = json.load(open('${META_FILE}'))['containerimage.digest']; print(d)")"
if [[ ! "$DIGEST" =~ ^sha256:[0-9a-f]{64}$ ]]; then
  echo "ERROR: Invalid image digest returned by buildx: '$DIGEST'" >&2
  exit 1
fi

PINNED_REF="${IMAGE_REPO}@${DIGEST}"
printf '%s\n' "$PINNED_REF" > "$WRITE_DIGEST_FILE"
echo "SANDBOX_IMAGE_DIGEST=${PINNED_REF}"

docker pull "$PINNED_REF"
run_confined_smoke "$PINNED_REF"
