#!/usr/bin/env bash
# =============================================================================
# TASK-419-1 (SCRUM-663 / STORY-419 / US-74): Air-Gapped Pre-Deploy Verification Gate
#
# Verifies an offline MANTA release bundle completely without WAN/internet access:
#   1. Runs `verify_airgap_bundle.py` (digest pins, tarball SHA-256, offline signature,
#      CycloneDX + SPDX SBOM validation) with zero outbound network calls.
#   2. Optionally verifies local air-gapped OCI registry signatures & SBOM attestations
#      via `cosign verify --offline` when `--verify-registry` is supplied.
#
# Usage:
#   bash infra/airgap/verify_offline_bundle.sh --bundle-dir /mnt/usb/manta-release
#   bash infra/airgap/verify_offline_bundle.sh --bundle-dir /mnt/usb/manta-release --json
# =============================================================================

set -euo pipefail

export COSIGN_EXPERIMENTAL=0

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUNDLE_DIR=""
MANIFEST_PATH=""
PUBLIC_KEY_PATH=""
TRUSTED_ROOT_PATH=""
VERIFY_REGISTRY=0
AS_JSON=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --bundle-dir)
      BUNDLE_DIR="$2"
      shift 2
      ;;
    --manifest)
      MANIFEST_PATH="$2"
      shift 2
      ;;
    --public-key)
      PUBLIC_KEY_PATH="$2"
      shift 2
      ;;
    --trusted-root)
      TRUSTED_ROOT_PATH="$2"
      shift 2
      ;;
    --verify-registry)
      VERIFY_REGISTRY=1
      shift
      ;;
    --json)
      AS_JSON=1
      shift
      ;;
    -h|--help)
      sed -n '2,16p' "$0"
      exit 0
      ;;
    *)
      echo "ERROR: Unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

if [[ -z "$BUNDLE_DIR" ]]; then
  echo "ERROR: --bundle-dir is required." >&2
  exit 2
fi

PY_ARGS=(
  "${SCRIPT_DIR}/verify_airgap_bundle.py"
  "--bundle-dir" "$BUNDLE_DIR"
)

if [[ -n "$MANIFEST_PATH" ]]; then
  PY_ARGS+=("--manifest" "$MANIFEST_PATH")
fi
if [[ -n "$PUBLIC_KEY_PATH" ]]; then
  PY_ARGS+=("--public-key" "$PUBLIC_KEY_PATH")
fi
if [[ "$AS_JSON" -eq 1 ]]; then
  PY_ARGS+=("--json")
fi

PYTHON_BIN="python3"
if ! command -v "$PYTHON_BIN" >/dev/null 2>&1; then
  PYTHON_BIN="python"
fi

"$PYTHON_BIN" "${PY_ARGS[@]}"

if [[ "$VERIFY_REGISTRY" -eq 1 ]]; then
  if ! command -v cosign >/dev/null 2>&1; then
    echo "ERROR: --verify-registry requested but 'cosign' CLI is not installed." >&2
    exit 1
  fi

  EFFECTIVE_MANIFEST="${MANIFEST_PATH:-${BUNDLE_DIR}/bundle-manifest.json}"
  EFFECTIVE_KEY="${PUBLIC_KEY_PATH:-${BUNDLE_DIR}/cosign.pub}"
  IMAGE_REFS="$("$PYTHON_BIN" -c 'import json,sys; m=json.load(open(sys.argv[1])); print("\n".join(v["image_ref"] for v in m["images"].values()))' "$EFFECTIVE_MANIFEST")"

  VERIFY_FLAGS=(--offline)
  if [[ -n "$TRUSTED_ROOT_PATH" ]]; then
    VERIFY_FLAGS+=(--trusted-root "$TRUSTED_ROOT_PATH")
  else
    VERIFY_FLAGS+=(--insecure-ignore-tlog --key "$EFFECTIVE_KEY")
  fi

  while IFS= read -r ref; do
    [[ -z "$ref" ]] && continue
    cosign verify "${VERIFY_FLAGS[@]}" "$ref" >/dev/null
    cosign verify-attestation --type cyclonedx "${VERIFY_FLAGS[@]}" "$ref" >/dev/null
    cosign verify-attestation --type spdxjson "${VERIFY_FLAGS[@]}" "$ref" >/dev/null
  done <<< "$IMAGE_REFS"
fi
