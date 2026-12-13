"""Automated tests for TASK-419-2 (SCRUM-662 / US-74): Offline .safetensors-only local model loader."""

from __future__ import annotations

import json
from pathlib import Path
import socket
import struct
from typing import Any

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec, ed25519
import pytest

from app.ai import (
    AI_MODE_LOCAL_ONLY,
    ForbiddenCheckpointFormatError,
    InvalidSafeTensorsFormatError,
    LocalAIClient,
    LocalSafeTensorsModelLoader,
    ManifestSignatureError,
    ModelChecksumMismatchError,
    bootstrap_local_inference_models,
    compute_file_sha256,
    create_ai_client,
    sign_model_manifest,
    write_safetensors_file,
)
from app.config import settings


def _generate_keypair(kind: str = "ecdsa") -> tuple[bytes, bytes]:
    if kind == "ed25519":
        priv = ed25519.Ed25519PrivateKey.generate()
    else:
        priv = ec.generate_private_key(ec.SECP256R1())
    priv_pem = priv.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    )
    pub_pem = priv.public_key().public_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PublicFormat.SubjectPublicKeyInfo,
    )
    return priv_pem, pub_pem


def _build_signed_model_dir(
    root: Path,
    *,
    key_kind: str = "ecdsa",
    detached_signature: bool = True,
) -> tuple[Path, Path, Path, bytes]:
    models_dir = root / "models"
    models_dir.mkdir(parents=True, exist_ok=True)
    priv_pem, pub_pem = _generate_keypair(key_kind)

    pub_path = models_dir / "cosign.pub"
    pub_path.write_bytes(pub_pem)

    weight_path = models_dir / "qwen2.5-0.5b" / "model.safetensors"
    tensor_bytes = struct.pack("<4f", 0.25, -0.5, 1.0, 2.0)
    write_safetensors_file(
        weight_path,
        {"embed.weight": ("F32", [2, 2], tensor_bytes)},
        metadata={"format": "pt", "quantization": "none"},
    )
    sha = compute_file_sha256(weight_path)
    size_bytes = weight_path.stat().st_size

    manifest: dict[str, Any] = {
        "schema_version": "1.0",
        "models": {
            "qwen2.5:0.5b": {
                "format": "safetensors",
                "files": [
                    {
                        "path": "qwen2.5-0.5b/model.safetensors",
                        "sha256": sha,
                        "size_bytes": size_bytes,
                    }
                ],
            }
        },
    }
    sig_bytes = sign_model_manifest(manifest, priv_pem)
    manifest_path = models_dir / "manifest.json"
    if detached_signature:
        manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
        Path(f"{manifest_path}.sig").write_bytes(sig_bytes)
    else:
        manifest["signature"] = sig_bytes.decode("ascii")
        manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")

    return models_dir, manifest_path, pub_path, tensor_bytes


def test_valid_safetensors_manifest_loads_completely_offline(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    models_dir, manifest_path, pub_path, expected_tensor = _build_signed_model_dir(
        tmp_path / "ecdsa", key_kind="ecdsa", detached_signature=True
    )

    # Prove zero outbound network connections are ever attempted.
    def _forbid_network(*args: Any, **kwargs: Any) -> Any:
        raise AssertionError("Outbound network access is strictly forbidden during model loading")

    monkeypatch.setattr(socket, "socket", _forbid_network)
    monkeypatch.setattr(socket, "create_connection", _forbid_network)

    loader = LocalSafeTensorsModelLoader(
        models_dir=models_dir,
        manifest_path=manifest_path,
        public_key_path=pub_path,
    )
    report = loader.verify_manifest()
    assert report.passed is True
    assert report.offline_only is True
    assert report.verified_models == ["qwen2.5:0.5b"]
    assert len(report.verified_files) == 1

    loaded_model = loader.load_model("qwen2.5:0.5b")
    assert loaded_model.model_name == "qwen2.5:0.5b"
    assert len(loaded_model.files) == 1
    assert loaded_model.files[0].tensors["embed.weight"] == expected_tensor

    loaded_single = loader.load_weight_file("qwen2.5-0.5b/model.safetensors")
    assert loaded_single.tensors["embed.weight"] == expected_tensor

    # Also verify Ed25519 embedded signature mode offline
    models_ed, manifest_ed, pub_ed, tensor_ed = _build_signed_model_dir(
        tmp_path / "ed25519", key_kind="ed25519", detached_signature=False
    )
    loader_ed = LocalSafeTensorsModelLoader(
        models_dir=models_ed,
        manifest_path=manifest_ed,
        public_key_path=pub_ed,
    )
    loaded_ed = loader_ed.load_model("qwen2.5:0.5b")
    assert loaded_ed.files[0].tensors["embed.weight"] == tensor_ed


@pytest.mark.parametrize("ext", [".pkl", ".pt", ".pth", ".bin"])
def test_rejects_pickle_checkpoints_by_extension_and_directory_scan(
    tmp_path: Path, ext: str
) -> None:
    models_dir, manifest_path, pub_path, _ = _build_signed_model_dir(tmp_path)
    loader = LocalSafeTensorsModelLoader(
        models_dir=models_dir,
        manifest_path=manifest_path,
        public_key_path=pub_path,
    )

    # 1. Direct weight load of forbidden checkpoint extension fails closed
    bad_file = models_dir / "qwen2.5-0.5b" / f"weights{ext}"
    bad_file.write_bytes(b"\x80\x04dummy-pickle")
    with pytest.raises(ForbiddenCheckpointFormatError):
        loader.load_weight_file(bad_file)

    # 2. Directory scan during manifest verification / model load rejects stray pickle checkpoint
    with pytest.raises(ForbiddenCheckpointFormatError):
        loader.verify_manifest()

    with pytest.raises(ForbiddenCheckpointFormatError):
        loader.load_model("qwen2.5:0.5b")


def test_rejects_disguised_pickle_or_zip_payload_with_safetensors_extension(tmp_path: Path) -> None:
    models_dir = tmp_path / "models"
    models_dir.mkdir()
    priv_pem, pub_pem = _generate_keypair("ecdsa")
    (models_dir / "cosign.pub").write_bytes(pub_pem)

    # Create a PyTorch ZIP/pickle payload disguised as `.safetensors`
    disguised = models_dir / "evil" / "model.safetensors"
    disguised.parent.mkdir(parents=True)
    disguised.write_bytes(b"PK\x03\x04\x14\x00\x00\x00fake-torch-zip-pickle")

    manifest = {
        "schema_version": "1.0",
        "models": {
            "evil": {
                "format": "safetensors",
                "files": [
                    {
                        "path": "evil/model.safetensors",
                        "sha256": compute_file_sha256(disguised),
                    }
                ],
            }
        },
    }
    manifest_path = models_dir / "manifest.json"
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
    Path(f"{manifest_path}.sig").write_bytes(sign_model_manifest(manifest, priv_pem))

    loader = LocalSafeTensorsModelLoader(models_dir=models_dir, manifest_path=manifest_path)
    with pytest.raises(ForbiddenCheckpointFormatError):
        loader.verify_manifest()

    # Corrupt binary header length also fails closed
    disguised.write_bytes(struct.pack("<Q", 999999) + b"{}")
    manifest["models"]["evil"]["files"][0]["sha256"] = compute_file_sha256(disguised)
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
    Path(f"{manifest_path}.sig").write_bytes(sign_model_manifest(manifest, priv_pem))
    with pytest.raises(InvalidSafeTensorsFormatError):
        loader.verify_manifest()


def test_rejects_checksum_mismatch_and_invalid_or_missing_signature(tmp_path: Path) -> None:
    models_dir, manifest_path, pub_path, _ = _build_signed_model_dir(tmp_path / "case1")
    loader = LocalSafeTensorsModelLoader(
        models_dir=models_dir,
        manifest_path=manifest_path,
        public_key_path=pub_path,
    )

    # 1. Tamper 1 byte in model.safetensors -> ModelChecksumMismatchError
    weight_file = models_dir / "qwen2.5-0.5b" / "model.safetensors"
    raw = bytearray(weight_file.read_bytes())
    raw[-1] ^= 0xFF
    weight_file.write_bytes(bytes(raw))
    with pytest.raises(ModelChecksumMismatchError):
        loader.load_model("qwen2.5:0.5b")

    # 2. Tamper manifest without re-signing -> ManifestSignatureError
    models2, manifest2, pub2, _ = _build_signed_model_dir(tmp_path / "case2")
    mdata = json.loads(manifest2.read_text(encoding="utf-8"))
    mdata["schema_version"] = "1.1"
    manifest2.write_text(json.dumps(mdata), encoding="utf-8")
    loader2 = LocalSafeTensorsModelLoader(
        models_dir=models2, manifest_path=manifest2, public_key_path=pub2
    )
    with pytest.raises(ManifestSignatureError):
        loader2.verify_manifest()

    # 3. Missing signature file -> ManifestSignatureError
    Path(f"{manifest2}.sig").unlink()
    with pytest.raises(ManifestSignatureError):
        loader2.verify_manifest()

    # 4. Wrong public key -> ManifestSignatureError
    models3, manifest3, pub3, _ = _build_signed_model_dir(tmp_path / "case3")
    _other_priv, other_pub = _generate_keypair("ecdsa")
    pub3.write_bytes(other_pub)
    loader3 = LocalSafeTensorsModelLoader(
        models_dir=models3, manifest_path=manifest3, public_key_path=pub3
    )
    with pytest.raises(ManifestSignatureError):
        loader3.verify_manifest()


async def test_local_inference_bootstrap_integrates_with_local_ai_client(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    models_dir, manifest_path, pub_path, _ = _build_signed_model_dir(tmp_path)

    # 1. Explicit bootstrap enforcement passes on valid signed safetensors manifest
    monkeypatch.setattr(settings, "AIRGAP_MODE", True)
    monkeypatch.setattr(settings, "LOCAL_MODEL_WEIGHTS_DIR", str(models_dir))
    monkeypatch.setattr(settings, "LOCAL_MODEL_MANIFEST_PATH", str(manifest_path))
    monkeypatch.setattr(settings, "LOCAL_MODEL_PUBLIC_KEY_PATH", str(pub_path))

    client = create_ai_client(AI_MODE_LOCAL_ONLY)
    try:
        assert isinstance(client, LocalAIClient)
        assert client.model_integrity_report.enforced is True
        assert client.model_integrity_report.verified is True
        assert client.model_integrity_report.offline_only is True
        assert client.model_integrity_report.verified_models == ["qwen2.5:0.5b"]
    finally:
        await client.aclose()

    # 2. Tampering a weight file causes LocalAIClient bootstrap to fail closed
    weight_file = models_dir / "qwen2.5-0.5b" / "model.safetensors"
    weight_file.write_bytes(weight_file.read_bytes()[:-1] + b"\x00")
    with pytest.raises(ModelChecksumMismatchError):
        LocalAIClient()

    # 3. Disabled enforcement in standard non-airgap dev mode stays non-breaking
    monkeypatch.setattr(settings, "AIRGAP_MODE", False)
    monkeypatch.setattr(settings, "LOCAL_MODEL_INTEGRITY_ENFORCED", False)
    monkeypatch.setattr(settings, "LOCAL_MODEL_WEIGHTS_DIR", None)
    monkeypatch.setattr(settings, "LOCAL_MODEL_MANIFEST_PATH", None)
    monkeypatch.setattr(settings, "LOCAL_MODEL_PUBLIC_KEY_PATH", None)
    report = bootstrap_local_inference_models()
    assert report.enforced is False
    assert report.verified is False
