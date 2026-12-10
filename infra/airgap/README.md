# MANTA Air-Gapped Deployment & Supply-Chain Verification (`TASK-419-1` / `US-74`)

This directory contains the offline verification gate and Docker Compose overlay for deploying MANTA in an air-gapped environment with zero outbound WAN connectivity.

## Contents

- [`verify_offline_bundle.sh`](./verify_offline_bundle.sh): Pre-deploy offline admission script enforcing immutable `@sha256` digests, tarball SHA-256 checksums, offline signature verification against `cosign.pub`, and CycloneDX/SPDX SBOM validation.
- [`verify_airgap_bundle.py`](./verify_airgap_bundle.py): Standalone Python verification engine invoked by `verify_offline_bundle.sh`.
- [`docker-compose.airgap.yml`](./docker-compose.airgap.yml): Compose overlay setting `pull_policy: never` on all services, `internal: true` on `manta_net`, `SANDBOX_IMAGE_PULL_POLICY=never`, disabled Cloud ZDR LLM endpoints, and read-only local `.safetensors` model mounts (`/opt/manta-models`).
- [`bundle-manifest.example.json`](./bundle-manifest.example.json): Reference bundle manifest schema.

## Air-Gapped Rollout Procedure

1. **Verify the sneakernet bundle completely offline** (refuses unsigned, modified, unpinned, or SBOM-missing artifacts):
   ```bash
   bash infra/airgap/verify_offline_bundle.sh \
     --bundle-dir /mnt/airgap/manta-release \
     --public-key /mnt/airgap/manta-release/cosign.pub
   ```
2. **Load verified OCI image tarballs into the local Docker daemon**:
   ```bash
   for tarfile in /mnt/airgap/manta-release/images/*.tar; do
     docker load -i "$tarfile"
   done
   ```
3. **Export immutable `@sha256` image pins from the verified manifest and start the stack**:
   ```bash
   export AIRGAP_BACKEND_IMAGE="ghcr.io/mimmo-gitter/manta-backend@sha256:..."
   export AIRGAP_WEB_IMAGE="ghcr.io/mimmo-gitter/manta-web@sha256:..."
   export AIRGAP_SANDBOX_IMAGE="ghcr.io/mimmo-gitter/manta-sandbox-python@sha256:..."
   export AIRGAP_MODELS_DIR="/var/lib/manta/models"

   docker compose --env-file backend/.env.prod \
     -f backend/docker-compose.yml \
     -f backend/docker-compose.prod.yml \
     -f backend/docker-compose.cd.yml \
     -f infra/airgap/docker-compose.airgap.yml \
     up -d
   ```
