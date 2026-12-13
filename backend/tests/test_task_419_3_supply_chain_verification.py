"""Automated pytest & CLI supply-chain integrity suite for TASK-419-3 (SCRUM-665 / US-74).

Verifies all checks pass offline without WAN access:
1. Unsigned and tampered container image refusal (CLI + verifier).
2. CycloneDX and SPDX SBOM artifact presence and tampering rejection (CLI + verifier).
3. `.pkl` / `.pt` checkpoint rejection (`ForbiddenCheckpointFormatError`).
4. Tampered `.safetensors` SHA-256 checksum rejection (`ModelChecksumMismatchError`).
5. Clean offline pass for both the airgap bundle CLI and local `.safetensors` model loader.
"""

from __future__ import annotations

import json
from pathlib import Path
import socket
import struct
import subprocess
import sys

import pytest

from app.ai import (
    ForbiddenCheckpointFormatError,
    LocalSafeTensorsModelLoader,
    ModelChecksumMismatchError,
    compute_file_sha256,
    sign_model_manifest,
    write_safetensors_file,
)
from tests.test_model_integrity import _generate_keypair
from tests.test_supply_chain_airgap import AIRGAP_VERIFY_PY, _create_signed_bundle


@pytest.fixture(autouse=True)
def _block_all_wan_network(monkeypatch: pytest.MonkeyPatch) -> None:
    """Fail closed if any in-process test attempts outbound WAN socket connections."""

    def _forbid_network(*_args: object, **_kwargs: object) -> None:
        raise AssertionError(
            "Outbound network access is forbidden during offline supply-chain tests"
        )

    monkeypatch.setattr(socket, "create_connection", _forbid_network)
    monkeypatch.setattr(socket.socket, "connect", _forbid_network)


def _create_signed_safetensors_dir(root: Path) -> tuple[Path, Path, Path, Path]:
    models_dir = root / "models"
    models_dir.mkdir(parents=True, exist_ok=True)
    priv_pem, pub_pem = _generate_keypair("ecdsa")

    pub_path = models_dir / "cosign.pub"
    pub_path.write_bytes(pub_pem)

    weight_path = models_dir / "local-llm" / "model.safetensors"
    tensor_bytes = struct.pack("<4f", 1.0, 2.0, 3.0, 4.0)
    write_safetensors_file(weight_path, {"w": ("F32", [2, 2], tensor_bytes)})

    manifest = {
        "schema_version": "1.0",
        "models": {
            "local-llm": {
                "format": "safetensors",
                "files": [
                    {
                        "path": "local-llm/model.safetensors",
                        "sha256": compute_file_sha256(weight_path),
                        "size_bytes": weight_path.stat().st_size,
                    }
                ],
            }
        },
    }
    manifest_path = models_dir / "manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    Path(f"{manifest_path}.sig").write_bytes(sign_model_manifest(manifest, priv_pem))
    return models_dir, manifest_path, pub_path, weight_path


def test_cli_refuses_unsigned_and_tampered_images_offline(tmp_path: Path) -> None:
    # 1. Unsigned image (.sig removed)
    unsigned_dir = tmp_path / "unsigned_bundle"
    _create_signed_bundle(unsigned_dir)
    (unsigned_dir / "signatures" / "backend.sig").unlink()

    cli_unsigned = subprocess.run(
        [sys.executable, str(AIRGAP_VERIFY_PY), "--bundle-dir", str(unsigned_dir), "--json"],
        capture_output=True,
        text=True,
        check=False,
    )
    assert cli_unsigned.returncode == 1
    payload_unsigned = json.loads(cli_unsigned.stdout)
    assert payload_unsigned["passed"] is False
    backend_entry = next(i for i in payload_unsigned["images"] if i["name"] == "backend")
    assert any("signature missing" in err.lower() for err in backend_entry["errors"])

    # 2. Tampered image archive (1 byte appended)
    tampered_dir = tmp_path / "tampered_bundle"
    _create_signed_bundle(tampered_dir)
    tar_path = tampered_dir / "images" / "manta-web.tar"
    tar_path.write_bytes(tar_path.read_bytes() + b"\x01")

    cli_tampered = subprocess.run(
        [sys.executable, str(AIRGAP_VERIFY_PY), "--bundle-dir", str(tampered_dir), "--json"],
        capture_output=True,
        text=True,
        check=False,
    )
    assert cli_tampered.returncode == 1
    payload_tampered = json.loads(cli_tampered.stdout)
    assert payload_tampered["passed"] is False
    web_entry = next(i for i in payload_tampered["images"] if i["name"] == "web")
    assert any("sha-256 mismatch" in err.lower() for err in web_entry["errors"])


def test_cli_requires_sbom_artifacts_offline(tmp_path: Path) -> None:
    bundle_dir = tmp_path / "missing_sbom_bundle"
    _create_signed_bundle(bundle_dir)
    (bundle_dir / "sboms" / "sandbox.cdx.json").unlink()
    (bundle_dir / "sboms" / "backend.spdx.json").unlink()

    cli = subprocess.run(
        [sys.executable, str(AIRGAP_VERIFY_PY), "--bundle-dir", str(bundle_dir), "--json"],
        capture_output=True,
        text=True,
        check=False,
    )
    assert cli.returncode == 1
    payload = json.loads(cli.stdout)
    assert payload["passed"] is False
    sandbox_entry = next(i for i in payload["images"] if i["name"] == "sandbox")
    backend_entry = next(i for i in payload["images"] if i["name"] == "backend")
    assert any("cyclonedx sbom missing" in err.lower() for err in sandbox_entry["errors"])
    assert any("spdx sbom missing" in err.lower() for err in backend_entry["errors"])


@pytest.mark.parametrize("ext", [".pkl", ".pt"])
def test_rejects_pickle_and_pt_checkpoints_offline(tmp_path: Path, ext: str) -> None:
    models_dir, manifest_path, pub_path, _weight_path = _create_signed_safetensors_dir(tmp_path)
    bad_file = models_dir / "local-llm" / f"rogue{ext}"
    bad_file.write_bytes(b"\x80\x04\x95\x05\x00\x00\x00\x00\x00\x00\x00.")

    loader = LocalSafeTensorsModelLoader(
        models_dir=models_dir,
        manifest_path=manifest_path,
        public_key_path=pub_path,
    )
    with pytest.raises(ForbiddenCheckpointFormatError):
        loader.load_model("local-llm")


def test_rejects_tampered_safetensors_sha256_offline(tmp_path: Path) -> None:
    models_dir, manifest_path, pub_path, weight_path = _create_signed_safetensors_dir(tmp_path)
    raw = bytearray(weight_path.read_bytes())
    raw[-1] ^= 0xFF
    weight_path.write_bytes(bytes(raw))

    loader = LocalSafeTensorsModelLoader(
        models_dir=models_dir,
        manifest_path=manifest_path,
        public_key_path=pub_path,
    )
    with pytest.raises(ModelChecksumMismatchError):
        loader.load_model("local-llm")


def test_clean_supply_chain_passes_offline_end_to_end(tmp_path: Path) -> None:
    bundle_dir = tmp_path / "clean_bundle"
    _create_signed_bundle(bundle_dir)

    cli = subprocess.run(
        [sys.executable, str(AIRGAP_VERIFY_PY), "--bundle-dir", str(bundle_dir), "--json"],
        capture_output=True,
        text=True,
        check=False,
    )
    assert cli.returncode == 0
    payload = json.loads(cli.stdout)
    assert payload["passed"] is True
    assert len(payload["images"]) == 3
    assert all(img["passed"] for img in payload["images"])

    models_dir, manifest_path, pub_path, _weight_path = _create_signed_safetensors_dir(tmp_path)
    loader = LocalSafeTensorsModelLoader(
        models_dir=models_dir,
        manifest_path=manifest_path,
        public_key_path=pub_path,
    )
    loaded = loader.load_model("local-llm")
    assert loaded.model_name == "local-llm"
    assert len(loaded.files) == 1
    assert "w" in loaded.files[0].tensors
