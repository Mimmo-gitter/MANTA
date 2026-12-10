"""Automated tests for TASK-419-1 (SCRUM-663 / US-74): Cosign signing, SBOMs,
deploy-time admission gate, and infra/airgap/ offline verification bundle."""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path
import subprocess
import sys
from typing import Any

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
import yaml

from scripts.verify_cd_cve_gate import validate_cd_workflow

REPO_ROOT = Path(__file__).resolve().parents[2]
DEPLOY_WORKFLOW_PATH = REPO_ROOT / ".github" / "workflows" / "deploy.yml"
AIRGAP_DIR = REPO_ROOT / "infra" / "airgap"
AIRGAP_COMPOSE_PATH = AIRGAP_DIR / "docker-compose.airgap.yml"
AIRGAP_VERIFY_PY = AIRGAP_DIR / "verify_airgap_bundle.py"
AIRGAP_VERIFY_SH = AIRGAP_DIR / "verify_offline_bundle.sh"


def _load_verify_airgap_module() -> Any:
    spec = importlib.util.spec_from_file_location("verify_airgap_bundle", AIRGAP_VERIFY_PY)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


def _generate_ecdsa_keypair(bundle_dir: Path) -> tuple[bytes, Path]:
    private_key = ec.generate_private_key(ec.SECP256R1())
    priv_pem = private_key.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    )
    pub_pem = private_key.public_key().public_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PublicFormat.SubjectPublicKeyInfo,
    )
    pub_path = bundle_dir / "cosign.pub"
    pub_path.write_bytes(pub_pem)
    return priv_pem, pub_path


def _create_signed_bundle(bundle_dir: Path) -> tuple[Any, bytes, Path, dict[str, Any]]:
    mod = _load_verify_airgap_module()
    bundle_dir.mkdir(parents=True, exist_ok=True)
    (bundle_dir / "images").mkdir(exist_ok=True)
    (bundle_dir / "sboms").mkdir(exist_ok=True)
    (bundle_dir / "signatures").mkdir(exist_ok=True)

    priv_pem, pub_path = _generate_ecdsa_keypair(bundle_dir)

    image_specs = {
        "backend": (
            "ghcr.io/mimmo-gitter/manta-backend@sha256:" + "a" * 64,
            b"fake-oci-backend-tar-content-v1",
        ),
        "web": (
            "ghcr.io/mimmo-gitter/manta-web@sha256:" + "b" * 64,
            b"fake-oci-web-tar-content-v1",
        ),
        "sandbox": (
            "ghcr.io/mimmo-gitter/manta-sandbox-python@sha256:" + "c" * 64,
            b"fake-oci-sandbox-tar-content-v1",
        ),
    }

    manifest_images: dict[str, Any] = {}
    for name, (ref, archive_bytes) in image_specs.items():
        archive_path = bundle_dir / "images" / f"manta-{name}.tar"
        archive_path.write_bytes(archive_bytes)
        archive_sha = mod.sha256_file(archive_path)

        cdx_path = bundle_dir / "sboms" / f"{name}.cdx.json"
        cdx_path.write_text(
            json.dumps({"bomFormat": "CycloneDX", "specVersion": "1.5", "components": []}),
            encoding="utf-8",
        )
        cdx_sha = mod.sha256_file(cdx_path)

        spdx_path = bundle_dir / "sboms" / f"{name}.spdx.json"
        spdx_path.write_text(
            json.dumps({"spdxVersion": "SPDX-2.3", "SPDXID": "SPDXRef-DOCUMENT", "packages": []}),
            encoding="utf-8",
        )
        spdx_sha = mod.sha256_file(spdx_path)

        payload_bytes = mod.canonical_signing_payload(
            name=name,
            image_ref=ref,
            archive_sha256=archive_sha,
            cyclonedx_sha256=cdx_sha,
            spdx_sha256=spdx_sha,
        )
        payload_path = bundle_dir / "signatures" / f"{name}.payload.json"
        payload_path.write_bytes(payload_bytes)

        sig_bytes = mod.sign_payload_bytes(payload_bytes, priv_pem)
        sig_path = bundle_dir / "signatures" / f"{name}.sig"
        sig_path.write_bytes(sig_bytes)

        manifest_images[name] = {
            "image_ref": ref,
            "archive_file": f"images/manta-{name}.tar",
            "archive_sha256": archive_sha,
            "cyclonedx_sbom": f"sboms/{name}.cdx.json",
            "cyclonedx_sha256": cdx_sha,
            "spdx_sbom": f"sboms/{name}.spdx.json",
            "spdx_sha256": spdx_sha,
            "payload_file": f"signatures/{name}.payload.json",
            "signature_file": f"signatures/{name}.sig",
        }

    manifest = {"schema_version": "1.0", "signing_mode": "key", "images": manifest_images}
    manifest_path = bundle_dir / "bundle-manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    return mod, priv_pem, pub_path, manifest


# ---------------------------------------------------------------------------
# 1. deploy.yml Cosign Signing, CycloneDX/SPDX SBOMs & Admission Gate
# ---------------------------------------------------------------------------


def test_deploy_workflow_enforces_cosign_signing_sbom_attestations_and_gate() -> None:
    assert DEPLOY_WORKFLOW_PATH.is_file()
    raw = DEPLOY_WORKFLOW_PATH.read_text(encoding="utf-8")
    wf = yaml.safe_load(raw)

    assert validate_cd_workflow(wf) == []

    perms = wf.get("permissions", {})
    assert perms.get("id-token") == "write"
    assert perms.get("attestations") == "write"
    assert perms.get("packages") == "write"

    build_outputs = wf["jobs"]["build"]["outputs"]
    assert "backend_image_digest" in build_outputs
    assert "web_image_digest" in build_outputs
    assert "sandbox_image_digest" in build_outputs

    sign_job = wf["jobs"]["sign-and-sbom"]
    assert set(sign_job["needs"]) == {"build", "cve-scan-gate"}
    sign_uses = " ".join(str(s.get("uses", "")) for s in sign_job["steps"])
    assert "cosign-installer" in sign_uses
    assert "download-syft" in sign_uses

    sign_runs = "\n".join(str(s.get("run", "")) for s in sign_job["steps"])
    assert "cyclonedx-json" in sign_runs
    assert "spdx-json" in sign_runs
    assert "cosign sign" in sign_runs
    assert "cosign attest" in sign_runs
    assert "--type cyclonedx" in sign_runs
    assert "--type spdxjson" in sign_runs

    deploy_job = wf["jobs"]["deploy"]
    assert set(deploy_job["needs"]) == {"build", "cve-scan-gate", "sign-and-sbom"}

    gate_idx = next(
        idx
        for idx, step in enumerate(deploy_job["steps"])
        if "Pre-Deploy Cosign" in str(step.get("name", ""))
    )
    promote_idx = next(
        idx
        for idx, step in enumerate(deploy_job["steps"])
        if "Promote verified SHA" in str(step.get("name", ""))
    )
    ssh_idx = next(
        idx
        for idx, step in enumerate(deploy_job["steps"])
        if "Deploy and verify stack over SSH" in str(step.get("name", ""))
    )
    assert gate_idx < promote_idx < ssh_idx

    gate_step = deploy_job["steps"][gate_idx]
    assert gate_step.get("continue-on-error") is not True
    gate_run = str(gate_step.get("run", ""))
    assert "cosign verify" in gate_run
    assert "cosign verify-attestation --type cyclonedx" in gate_run
    assert "cosign verify-attestation --type spdxjson" in gate_run


# ---------------------------------------------------------------------------
# 2. infra/airgap/ Compose Overlay & Offline Verification Tests
# ---------------------------------------------------------------------------


def test_airgap_compose_overlay_enforces_zero_egress_and_never_pull() -> None:
    assert AIRGAP_COMPOSE_PATH.is_file()
    assert AIRGAP_VERIFY_SH.is_file()
    assert (AIRGAP_DIR / "bundle-manifest.example.json").is_file()
    assert (AIRGAP_DIR / "README.md").is_file()

    compose = yaml.safe_load(AIRGAP_COMPOSE_PATH.read_text(encoding="utf-8"))
    services = compose["services"]
    for svc_name, svc_cfg in services.items():
        assert svc_cfg.get("pull_policy") == "never", f"{svc_name} must set pull_policy: never"

    for backend_svc in (
        "app",
        "worker",
        "db-init",
        "sweeper",
        "outbox-relay",
        "notification-consumer",
    ):
        assert "AIRGAP_BACKEND_IMAGE:?" in services[backend_svc]["image"]

    assert "AIRGAP_WEB_IMAGE:?" in services["web"]["image"]
    assert compose["networks"]["manta_net"]["internal"] is True

    for runtime_svc in ("app", "worker"):
        env_list = services[runtime_svc]["environment"]
        assert "AIRGAP_MODE=true" in env_list
        assert "SANDBOX_IMAGE_PULL_POLICY=never" in env_list
        assert "CLOUD_ZDR_LLM_BASE_URL=" in env_list
        assert "CLOUD_ZDR_API_KEY=" in env_list
        assert any("AIRGAP_SANDBOX_IMAGE:?" in item for item in env_list)


def test_airgap_bundle_valid_passes_offline(tmp_path: Path) -> None:
    mod, _priv, _pub, _manifest = _create_signed_bundle(tmp_path)
    res = mod.verify_airgap_bundle(bundle_dir=tmp_path)
    assert res.passed is True, res.to_dict()
    assert res.errors == ()
    assert len(res.images) == 3
    assert all(img.passed for img in res.images)

    cli = subprocess.run(
        [sys.executable, str(AIRGAP_VERIFY_PY), "--bundle-dir", str(tmp_path), "--json"],
        capture_output=True,
        text=True,
        check=False,
    )
    assert cli.returncode == 0
    payload = json.loads(cli.stdout)
    assert payload["passed"] is True


def test_airgap_bundle_rejects_unsigned_tampered_and_missing_sbom(tmp_path: Path) -> None:
    # 1. Unsigned image (missing signature file)
    b_unsigned = tmp_path / "unsigned"
    mod, _priv, _pub, _manifest = _create_signed_bundle(b_unsigned)
    (b_unsigned / "signatures" / "backend.sig").unlink()
    res_unsigned = mod.verify_airgap_bundle(bundle_dir=b_unsigned)
    assert res_unsigned.passed is False
    backend_res = next(i for i in res_unsigned.images if i.name == "backend")
    assert any("signature missing" in e.lower() for e in backend_res.errors)

    # 2. Tampered image archive (1-byte modification)
    b_tampered = tmp_path / "tampered"
    _create_signed_bundle(b_tampered)
    web_tar = b_tampered / "images" / "manta-web.tar"
    web_tar.write_bytes(web_tar.read_bytes() + b"\x00")
    res_tampered = mod.verify_airgap_bundle(bundle_dir=b_tampered)
    assert res_tampered.passed is False
    web_res = next(i for i in res_tampered.images if i.name == "web")
    assert any("sha-256 mismatch" in e.lower() for e in web_res.errors)

    # 3. Wrong public verification key
    b_wrong_key = tmp_path / "wrong_key"
    _create_signed_bundle(b_wrong_key)
    other_priv = ec.generate_private_key(ec.SECP256R1())
    (b_wrong_key / "cosign.pub").write_bytes(
        other_priv.public_key().public_bytes(
            encoding=serialization.Encoding.PEM,
            format=serialization.PublicFormat.SubjectPublicKeyInfo,
        )
    )
    res_wrong_key = mod.verify_airgap_bundle(bundle_dir=b_wrong_key)
    assert res_wrong_key.passed is False
    assert all(not img.passed for img in res_wrong_key.images)

    # 4. Missing CycloneDX or malformed SPDX SBOM
    b_bad_sbom = tmp_path / "bad_sbom"
    _create_signed_bundle(b_bad_sbom)
    (b_bad_sbom / "sboms" / "sandbox.cdx.json").unlink()
    (b_bad_sbom / "sboms" / "backend.spdx.json").write_text('{"invalid": true}', encoding="utf-8")
    res_bad_sbom = mod.verify_airgap_bundle(bundle_dir=b_bad_sbom)
    assert res_bad_sbom.passed is False
    sbx_res = next(i for i in res_bad_sbom.images if i.name == "sandbox")
    assert any("cyclonedx sbom missing" in e.lower() for e in sbx_res.errors)
    be_res = next(i for i in res_bad_sbom.images if i.name == "backend")
    assert any("spdxversion" in e.lower() for e in be_res.errors)

    # 5. Unpinned :latest image reference rejected
    b_unpinned = tmp_path / "unpinned"
    _create_signed_bundle(b_unpinned)
    m_path = b_unpinned / "bundle-manifest.json"
    m_data = json.loads(m_path.read_text(encoding="utf-8"))
    m_data["images"]["backend"]["image_ref"] = "ghcr.io/mimmo-gitter/manta-backend:latest"
    m_path.write_text(json.dumps(m_data), encoding="utf-8")
    res_unpinned = mod.verify_airgap_bundle(bundle_dir=b_unpinned)
    assert res_unpinned.passed is False
    be_unpinned = next(i for i in res_unpinned.images if i.name == "backend")
    assert any(":latest" in e.lower() for e in be_unpinned.errors)

    # CLI exits 1 on rejected bundle
    cli_fail = subprocess.run(
        [sys.executable, str(AIRGAP_VERIFY_PY), "--bundle-dir", str(b_tampered)],
        capture_output=True,
        text=True,
        check=False,
    )
    assert cli_fail.returncode == 1
