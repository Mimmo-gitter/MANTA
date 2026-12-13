"""Offline `.safetensors`-only local model weight loader & signed SHA-256 manifest verifier (TASK-419-2 / US-74)."""

from __future__ import annotations

import base64
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
import hashlib
import hmac
import json
import math
import os
from pathlib import Path
import struct
from typing import Any

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, ed25519
from pydantic import BaseModel, Field

from app.config import settings

ALLOWED_WEIGHT_EXTENSION: str = ".safetensors"
FORBIDDEN_CHECKPOINT_EXTENSIONS: frozenset[str] = frozenset(
    {
        ".pkl",
        ".pickle",
        ".pt",
        ".pth",
        ".bin",
        ".ckpt",
        ".joblib",
        ".mar",
        ".onnx",
    }
)
MAX_SAFETENSORS_HEADER_BYTES: int = 100 * 1024 * 1024  # 100 MiB safetensors spec cap

SAFETENSORS_DTYPE_SIZES: dict[str, int] = {
    "BOOL": 1,
    "U8": 1,
    "I8": 1,
    "F8_E5M2": 1,
    "F8_E4M3": 1,
    "I16": 2,
    "U16": 2,
    "F16": 2,
    "BF16": 2,
    "I32": 4,
    "U32": 4,
    "F32": 4,
    "I64": 8,
    "U64": 8,
    "F64": 8,
}

# Magic byte prefixes used by Torch/Python pickle/ZIP checkpoints
_ZIP_MAGIC_PREFIXES: tuple[bytes, ...] = (b"PK\x03\x04", b"PK\x05\x06", b"PK\x07\x08")
_PICKLE_MAGIC_PREFIXES: tuple[bytes, ...] = (
    b"\x80\x02",
    b"\x80\x03",
    b"\x80\x04",
    b"\x80\x05",
)


class ModelIntegrityError(RuntimeError):
    """Base fail-closed error raised by local model integrity verification."""


class ForbiddenCheckpointFormatError(ModelIntegrityError):
    """Raised when a pickle/legacy checkpoint format (.pkl, .pt, .pth, .bin, etc.) is encountered."""


class ManifestSignatureError(ModelIntegrityError):
    """Raised when the model manifest cryptographic signature is missing or invalid."""


class ModelChecksumMismatchError(ModelIntegrityError):
    """Raised when a local model weight file fails SHA-256 or byte-size verification."""


class InvalidSafeTensorsFormatError(ModelIntegrityError):
    """Raised when a `.safetensors` file violates binary header or tensor offset invariants."""


class ModelWeightFileSpec(BaseModel):
    """Signed manifest entry for a single `.safetensors` weight shard."""

    path: str = Field(..., min_length=1)
    sha256: str = Field(..., pattern=r"^[0-9a-f]{64}$")
    size_bytes: int | None = Field(default=None, ge=1)


class ModelManifestEntry(BaseModel):
    """Signed manifest definition for a named local model."""

    format: str = "safetensors"
    files: list[ModelWeightFileSpec] = Field(..., min_length=1)


class SignedModelManifest(BaseModel):
    """Top-level signed offline manifest for local air-gapped inference weights."""

    schema_version: str = "1.0"
    models: dict[str, ModelManifestEntry] = Field(..., min_length=1)
    signature: str | None = None


@dataclass(frozen=True, slots=True)
class SafeTensorsTensorMeta:
    """Validated tensor descriptor parsed from a `.safetensors` header."""

    name: str
    dtype: str
    shape: tuple[int, ...]
    data_offsets: tuple[int, int]


@dataclass(frozen=True, slots=True)
class SafeTensorsHeaderInfo:
    """Validated binary header summary for a `.safetensors` file."""

    header_size: int
    file_size: int
    metadata: dict[str, str]
    tensors: dict[str, SafeTensorsTensorMeta]


class VerifiedWeightFile(BaseModel):
    """Verification outcome for one `.safetensors` file."""

    model_name: str
    relative_path: str
    absolute_path: str
    sha256: str
    size_bytes: int
    tensor_count: int


class ManifestVerificationReport(BaseModel):
    """Aggregate offline verification report over a signed model manifest."""

    passed: bool
    offline_only: bool = True
    models_dir: str
    manifest_path: str
    verified_models: list[str] = Field(default_factory=list)
    verified_files: list[VerifiedWeightFile] = Field(default_factory=list)


@dataclass(frozen=True, slots=True)
class LoadedSafeTensorsWeightFile:
    """In-memory verified `.safetensors` weight file with raw tensor buffers."""

    relative_path: str
    sha256: str
    header: SafeTensorsHeaderInfo
    tensors: dict[str, bytes]


@dataclass(frozen=True, slots=True)
class LoadedSafeTensorsModel:
    """Complete offline-verified model weights loaded strictly from `.safetensors` files."""

    model_name: str
    files: tuple[LoadedSafeTensorsWeightFile, ...]
    verified_sha256s: dict[str, str]


class LocalModelBootstrapReport(BaseModel):
    """Result recorded during local inference client / app startup bootstrap."""

    enforced: bool
    verified: bool
    offline_only: bool = True
    models_dir: str | None = None
    manifest_path: str | None = None
    verified_models: list[str] = Field(default_factory=list)
    verified_file_count: int = 0


def compute_file_sha256(path: Path) -> str:
    """Compute lowercase hexadecimal SHA-256 checksum of `path` using bounded streaming reads."""
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(65_536), b""):
            digest.update(chunk)
    return digest.hexdigest()


def canonical_manifest_payload(manifest: Mapping[str, Any]) -> bytes:
    """Produce deterministic canonical JSON bytes covered by the manifest signature."""
    payload = {k: v for k, v in manifest.items() if k != "signature"}
    return json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8")


def sign_model_manifest(
    manifest: Mapping[str, Any],
    private_key_pem: bytes,
    *,
    password: bytes | None = None,
) -> bytes:
    """Sign `manifest` offline with an ECDSA P-256 or Ed25519 private key (base64 output)."""
    payload = canonical_manifest_payload(manifest)
    key = serialization.load_pem_private_key(private_key_pem, password=password)
    if isinstance(key, ec.EllipticCurvePrivateKey):
        raw_sig = key.sign(payload, ec.ECDSA(hashes.SHA256()))
    elif isinstance(key, ed25519.Ed25519PrivateKey):
        raw_sig = key.sign(payload)
    else:
        raise TypeError(f"Unsupported signing key type: {type(key).__name__}")
    return base64.b64encode(raw_sig)


def verify_model_manifest_signature(
    manifest: Mapping[str, Any],
    signature_bytes: bytes,
    public_key_pem: bytes,
) -> bool:
    """Verify `manifest` offline against a PEM public key (ECDSA SHA-256 or Ed25519)."""
    payload = canonical_manifest_payload(manifest)
    pub = serialization.load_pem_public_key(public_key_pem)
    raw_sig = signature_bytes.strip()
    if not raw_sig:
        return False
    try:
        decoded_sig = base64.b64decode(raw_sig, validate=True)
    except Exception:
        return False

    try:
        if isinstance(pub, ec.EllipticCurvePublicKey):
            pub.verify(decoded_sig, payload, ec.ECDSA(hashes.SHA256()))
            return True
        if isinstance(pub, ed25519.Ed25519PublicKey):
            pub.verify(decoded_sig, payload)
            return True
    except InvalidSignature:
        return False
    return False


def validate_weight_extension(path: Path | str) -> None:
    """Strictly enforce `.safetensors`-only weights and reject all pickle/legacy checkpoints."""
    p = Path(path)
    suffix = p.suffix.lower()
    if suffix in FORBIDDEN_CHECKPOINT_EXTENSIONS:
        raise ForbiddenCheckpointFormatError(
            f"Forbidden pickle/legacy checkpoint format {suffix!r} rejected: {p.name!r} "
            "(only '.safetensors' weights are permitted)"
        )
    if suffix != ALLOWED_WEIGHT_EXTENSION:
        raise ForbiddenCheckpointFormatError(
            f"Unsupported model weight extension {suffix!r} for {p.name!r}; "
            "only '.safetensors' is permitted"
        )


def _resolve_contained_path(root_dir: Path, raw_rel_path: str) -> Path:
    if not isinstance(raw_rel_path, str) or not raw_rel_path.strip():
        raise ModelIntegrityError("Manifest weight path must be a non-empty relative path")
    rel_clean = raw_rel_path.strip().replace("\\", "/")
    if rel_clean.startswith("/") or ".." in Path(rel_clean).parts:
        raise ModelIntegrityError(f"Unsafe manifest path traversal rejected: {raw_rel_path!r}")
    root_resolved = root_dir.resolve()
    candidate = (root_resolved / rel_clean).resolve()
    if root_resolved == candidate or root_resolved not in candidate.parents:
        raise ModelIntegrityError(
            f"Model weight path {raw_rel_path!r} escapes model directory {root_resolved}"
        )
    return candidate


def _reject_forbidden_checkpoints_in_dir(scan_dir: Path, *, root_dir: Path) -> None:
    if not scan_dir.is_dir():
        return
    for dirpath, _dirnames, filenames in os.walk(scan_dir):
        for fname in sorted(filenames):
            fpath = Path(dirpath) / fname
            if fpath.suffix.lower() in FORBIDDEN_CHECKPOINT_EXTENSIONS:
                rel = fpath.resolve().relative_to(root_dir.resolve()).as_posix()
                raise ForbiddenCheckpointFormatError(
                    f"Forbidden pickle/legacy checkpoint detected in offline model directory: {rel!r}"
                )


def validate_safetensors_binary(path: Path) -> SafeTensorsHeaderInfo:
    """
    Validate binary `.safetensors` structure and reject disguised pickle/ZIP payloads.

    Pure-Python spec parser requiring zero network access and zero pickle deserialization.
    """
    validate_weight_extension(path)
    if not path.is_file():
        raise ModelIntegrityError(f"Model weight file does not exist: {path}")

    file_size = path.stat().st_size
    if file_size < 10:
        raise InvalidSafeTensorsFormatError(
            f"File {path.name!r} is too small ({file_size} bytes) to be valid .safetensors"
        )

    with path.open("rb") as fh:
        prefix = fh.read(8)
        if any(prefix.startswith(magic) for magic in _ZIP_MAGIC_PREFIXES):
            raise ForbiddenCheckpointFormatError(
                f"ZIP/PyTorch checkpoint payload disguised as {path.name!r} rejected"
            )
        if any(prefix.startswith(magic) for magic in _PICKLE_MAGIC_PREFIXES):
            raise ForbiddenCheckpointFormatError(
                f"Python pickle checkpoint payload disguised as {path.name!r} rejected"
            )

        (header_size,) = struct.unpack("<Q", prefix)
        if header_size <= 0 or header_size > MAX_SAFETENSORS_HEADER_BYTES:
            raise InvalidSafeTensorsFormatError(
                f"Invalid .safetensors header length {header_size} in {path.name!r}"
            )
        if 8 + header_size > file_size:
            raise InvalidSafeTensorsFormatError(
                f"Truncated .safetensors header in {path.name!r}: "
                f"header requires {8 + header_size} bytes, file has {file_size}"
            )
        raw_header = fh.read(header_size)

    try:
        header_obj = json.loads(raw_header.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise InvalidSafeTensorsFormatError(
            f"Corrupt .safetensors JSON header in {path.name!r}: {exc}"
        ) from exc

    if not isinstance(header_obj, dict):
        raise InvalidSafeTensorsFormatError(
            f".safetensors header root must be a JSON object in {path.name!r}"
        )

    data_len = file_size - (8 + header_size)
    metadata: dict[str, str] = {}
    tensors: dict[str, SafeTensorsTensorMeta] = {}

    for key, val in header_obj.items():
        if key == "__metadata__":
            if not isinstance(val, dict) or not all(
                isinstance(mk, str) and isinstance(mv, str) for mk, mv in val.items()
            ):
                raise InvalidSafeTensorsFormatError(
                    f"Invalid __metadata__ block in {path.name!r}: expected string map"
                )
            metadata = dict(val)
            continue

        if not isinstance(val, dict):
            raise InvalidSafeTensorsFormatError(
                f"Tensor entry {key!r} must be an object in {path.name!r}"
            )
        dtype = str(val.get("dtype") or "")
        if dtype not in SAFETENSORS_DTYPE_SIZES:
            raise InvalidSafeTensorsFormatError(
                f"Unsupported tensor dtype {dtype!r} for {key!r} in {path.name!r}"
            )
        raw_shape = val.get("shape")
        if not isinstance(raw_shape, list) or not all(
            isinstance(dim, int) and not isinstance(dim, bool) and dim >= 0 for dim in raw_shape
        ):
            raise InvalidSafeTensorsFormatError(
                f"Invalid tensor shape {raw_shape!r} for {key!r} in {path.name!r}"
            )
        raw_offsets = val.get("data_offsets")
        if (
            not isinstance(raw_offsets, list)
            or len(raw_offsets) != 2
            or not all(isinstance(off, int) and not isinstance(off, bool) for off in raw_offsets)
        ):
            raise InvalidSafeTensorsFormatError(
                f"Invalid data_offsets {raw_offsets!r} for {key!r} in {path.name!r}"
            )
        start, end = raw_offsets[0], raw_offsets[1]
        if start < 0 or end < start or end > data_len:
            raise InvalidSafeTensorsFormatError(
                f"Out-of-bounds data_offsets [{start}, {end}] for {key!r} (data_len={data_len})"
            )
        expected_nbytes = math.prod(raw_shape) * SAFETENSORS_DTYPE_SIZES[dtype]
        if (end - start) != expected_nbytes:
            raise InvalidSafeTensorsFormatError(
                f"Tensor byte size mismatch for {key!r}: offsets span {end - start}, "
                f"shape/dtype require {expected_nbytes}"
            )
        tensors[key] = SafeTensorsTensorMeta(
            name=key,
            dtype=dtype,
            shape=tuple(raw_shape),
            data_offsets=(start, end),
        )

    return SafeTensorsHeaderInfo(
        header_size=header_size,
        file_size=file_size,
        metadata=metadata,
        tensors=tensors,
    )


def write_safetensors_file(
    path: Path,
    tensors: Mapping[str, tuple[str, Sequence[int], bytes]],
    *,
    metadata: Mapping[str, str] | None = None,
) -> Path:
    """Write a spec-compliant `.safetensors` binary file purely in Python (no pickle)."""
    validate_weight_extension(path)
    header: dict[str, Any] = {}
    if metadata:
        header["__metadata__"] = {str(k): str(v) for k, v in metadata.items()}

    chunks: list[bytes] = []
    cursor = 0
    for name in sorted(tensors):
        dtype, shape, raw_bytes = tensors[name]
        if dtype not in SAFETENSORS_DTYPE_SIZES:
            raise ValueError(f"Unsupported safetensors dtype {dtype!r}")
        expected_nbytes = math.prod(shape) * SAFETENSORS_DTYPE_SIZES[dtype]
        if len(raw_bytes) != expected_nbytes:
            raise ValueError(
                f"Tensor {name!r} byte length {len(raw_bytes)} does not match {shape} * {dtype}"
            )
        end = cursor + len(raw_bytes)
        header[name] = {
            "dtype": dtype,
            "shape": list(shape),
            "data_offsets": [cursor, end],
        }
        chunks.append(raw_bytes)
        cursor = end

    header_bytes = json.dumps(header, separators=(",", ":"), sort_keys=True).encode("utf-8")
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("wb") as fh:
        fh.write(struct.pack("<Q", len(header_bytes)))
        fh.write(header_bytes)
        for chunk in chunks:
            fh.write(chunk)
    return path


class LocalSafeTensorsModelLoader:
    """
    Enforces offline-only `.safetensors` local model loading with cryptographic
    manifest signature verification and strict SHA-256 integrity checks.
    """

    def __init__(
        self,
        *,
        models_dir: Path | str,
        manifest_path: Path | str | None = None,
        public_key_path: Path | str | None = None,
        signature_path: Path | str | None = None,
    ) -> None:
        self.models_dir = Path(models_dir).resolve()
        self.manifest_path = (
            Path(manifest_path).resolve()
            if manifest_path is not None
            else (self.models_dir / "manifest.json").resolve()
        )
        self.public_key_path = (
            Path(public_key_path).resolve()
            if public_key_path is not None
            else (self.models_dir / "cosign.pub").resolve()
        )
        self.signature_path = Path(signature_path).resolve() if signature_path is not None else None

    def _load_and_verify_signed_manifest(self) -> SignedModelManifest:
        if not self.models_dir.is_dir():
            raise ModelIntegrityError(f"Local models directory does not exist: {self.models_dir}")
        if not self.manifest_path.is_file():
            raise ManifestSignatureError(f"Signed model manifest not found at {self.manifest_path}")
        if not self.public_key_path.is_file():
            raise ManifestSignatureError(
                f"Manifest verification public key not found at {self.public_key_path}"
            )

        try:
            raw_manifest = json.loads(self.manifest_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise ManifestSignatureError(
                f"Failed to parse model manifest {self.manifest_path}: {exc}"
            ) from exc

        if not isinstance(raw_manifest, dict):
            raise ManifestSignatureError("Model manifest root must be a JSON object")

        sig_bytes: bytes | None = None
        if self.signature_path is not None:
            if not self.signature_path.is_file():
                raise ManifestSignatureError(
                    f"Detached manifest signature not found at {self.signature_path}"
                )
            sig_bytes = self.signature_path.read_bytes()
        else:
            default_sig = Path(f"{self.manifest_path}.sig")
            if default_sig.is_file():
                sig_bytes = default_sig.read_bytes()
            elif isinstance(raw_manifest.get("signature"), str) and raw_manifest["signature"]:
                sig_bytes = raw_manifest["signature"].encode("ascii")

        if not sig_bytes:
            raise ManifestSignatureError(
                f"Missing cryptographic signature for model manifest {self.manifest_path}"
            )

        pub_pem = self.public_key_path.read_bytes()
        if not verify_model_manifest_signature(raw_manifest, sig_bytes, pub_pem):
            raise ManifestSignatureError(
                f"Offline signature verification failed for model manifest {self.manifest_path}"
            )

        try:
            return SignedModelManifest.model_validate(raw_manifest)
        except Exception as exc:
            raise ModelIntegrityError(f"Invalid model manifest schema: {exc}") from exc

    def _verify_single_file(
        self,
        *,
        model_name: str,
        file_spec: ModelWeightFileSpec,
    ) -> tuple[Path, VerifiedWeightFile, SafeTensorsHeaderInfo]:
        validate_weight_extension(file_spec.path)
        file_path = _resolve_contained_path(self.models_dir, file_spec.path)
        validate_weight_extension(file_path)

        if not file_path.is_file():
            raise ModelIntegrityError(
                f"Model {model_name!r} weight file missing: {file_spec.path!r}"
            )

        actual_size = file_path.stat().st_size
        if file_spec.size_bytes is not None and actual_size != file_spec.size_bytes:
            raise ModelChecksumMismatchError(
                f"Size mismatch for {file_spec.path!r}: "
                f"expected {file_spec.size_bytes} bytes, got {actual_size}"
            )

        actual_sha = compute_file_sha256(file_path)
        if not hmac.compare_digest(actual_sha.lower(), file_spec.sha256.lower()):
            raise ModelChecksumMismatchError(
                f"SHA-256 checksum mismatch for {file_spec.path!r}: "
                f"expected {file_spec.sha256.lower()}, got {actual_sha.lower()}"
            )

        header = validate_safetensors_binary(file_path)
        verified = VerifiedWeightFile(
            model_name=model_name,
            relative_path=file_spec.path,
            absolute_path=str(file_path),
            sha256=actual_sha,
            size_bytes=actual_size,
            tensor_count=len(header.tensors),
        )
        return file_path, verified, header

    def verify_manifest(
        self,
        *,
        required_models: Sequence[str] | None = None,
        scan_for_forbidden_checkpoints: bool = True,
    ) -> ManifestVerificationReport:
        """
        Verify signed manifest, reject any pickle checkpoints, verify SHA-256 checksums,
        and validate `.safetensors` binary headers completely offline.
        """
        manifest = self._load_and_verify_signed_manifest()

        if scan_for_forbidden_checkpoints:
            _reject_forbidden_checkpoints_in_dir(self.models_dir, root_dir=self.models_dir)

        target_models = (
            list(required_models) if required_models is not None else sorted(manifest.models.keys())
        )
        verified_models: list[str] = []
        verified_files: list[VerifiedWeightFile] = []

        for model_name in target_models:
            entry = manifest.models.get(model_name)
            if entry is None:
                raise ModelIntegrityError(
                    f"Required local model {model_name!r} is missing from signed manifest"
                )
            if entry.format.strip().lower() != "safetensors":
                raise ForbiddenCheckpointFormatError(
                    f"Model {model_name!r} declares forbidden format {entry.format!r}; "
                    "only 'safetensors' is allowed"
                )
            for file_spec in entry.files:
                _path, verified_item, _header = self._verify_single_file(
                    model_name=model_name,
                    file_spec=file_spec,
                )
                verified_files.append(verified_item)
            verified_models.append(model_name)

        return ManifestVerificationReport(
            passed=True,
            offline_only=True,
            models_dir=str(self.models_dir),
            manifest_path=str(self.manifest_path),
            verified_models=verified_models,
            verified_files=verified_files,
        )

    def load_weight_file(self, file_path: Path | str) -> LoadedSafeTensorsWeightFile:
        """
        Load a single `.safetensors` file offline after verifying its extension,
        signed manifest membership, SHA-256 checksum, and binary layout.
        """
        raw_path = Path(file_path)
        validate_weight_extension(raw_path)

        resolved = (
            raw_path.resolve() if raw_path.is_absolute() else (self.models_dir / raw_path).resolve()
        )
        if self.models_dir not in resolved.parents:
            raise ModelIntegrityError(
                f"Weight file {raw_path} is outside trusted models_dir {self.models_dir}"
            )

        rel_posix = resolved.relative_to(self.models_dir).as_posix()
        manifest = self._load_and_verify_signed_manifest()

        matched: tuple[str, ModelWeightFileSpec] | None = None
        for model_name, entry in manifest.models.items():
            for spec in entry.files:
                if spec.path.strip().replace("\\", "/").lstrip("./") == rel_posix:
                    matched = (model_name, spec)
                    break
            if matched is not None:
                break

        if matched is None:
            raise ModelIntegrityError(
                f"Weight file {rel_posix!r} is not registered in signed manifest {self.manifest_path}"
            )

        model_name, spec = matched
        verified_path, verified_meta, header = self._verify_single_file(
            model_name=model_name,
            file_spec=spec,
        )
        return self._read_verified_tensors(
            verified_path, verified_meta.relative_path, verified_meta.sha256, header
        )

    def load_model(self, model_name: str) -> LoadedSafeTensorsModel:
        """Verify and load all `.safetensors` shards for `model_name` completely offline."""
        manifest = self._load_and_verify_signed_manifest()
        _reject_forbidden_checkpoints_in_dir(self.models_dir, root_dir=self.models_dir)

        entry = manifest.models.get(model_name)
        if entry is None:
            raise ModelIntegrityError(
                f"Model {model_name!r} not found in signed manifest {self.manifest_path}"
            )
        if entry.format.strip().lower() != "safetensors":
            raise ForbiddenCheckpointFormatError(
                f"Model {model_name!r} declares forbidden format {entry.format!r}"
            )

        loaded_files: list[LoadedSafeTensorsWeightFile] = []
        sha_map: dict[str, str] = {}
        for spec in entry.files:
            verified_path, verified_meta, header = self._verify_single_file(
                model_name=model_name,
                file_spec=spec,
            )
            loaded = self._read_verified_tensors(
                verified_path,
                verified_meta.relative_path,
                verified_meta.sha256,
                header,
            )
            loaded_files.append(loaded)
            sha_map[verified_meta.relative_path] = verified_meta.sha256

        return LoadedSafeTensorsModel(
            model_name=model_name,
            files=tuple(loaded_files),
            verified_sha256s=sha_map,
        )

    @staticmethod
    def _read_verified_tensors(
        path: Path,
        relative_path: str,
        sha256_hex: str,
        header: SafeTensorsHeaderInfo,
    ) -> LoadedSafeTensorsWeightFile:
        data_offset = 8 + header.header_size
        tensors: dict[str, bytes] = {}
        with path.open("rb") as fh:
            for tensor_name, meta in header.tensors.items():
                start, end = meta.data_offsets
                fh.seek(data_offset + start)
                tensors[tensor_name] = fh.read(end - start)
        return LoadedSafeTensorsWeightFile(
            relative_path=relative_path,
            sha256=sha256_hex,
            header=header,
            tensors=tensors,
        )


def bootstrap_local_inference_models(
    *,
    enforce: bool | None = None,
    models_dir: Path | str | None = None,
    manifest_path: Path | str | None = None,
    signature_path: Path | str | None = None,
    public_key_path: Path | str | None = None,
    required_models: Sequence[str] | None = None,
) -> LocalModelBootstrapReport:
    """
    Enforce offline `.safetensors`-only local model verification during local inference bootstrap.

    Active whenever `enforce=True`, `settings.AIRGAP_MODE`, `settings.LOCAL_MODEL_INTEGRITY_ENFORCED`,
    or an explicit `manifest_path` / `models_dir` is provided.
    """
    eff_models_dir = models_dir if models_dir is not None else settings.LOCAL_MODEL_WEIGHTS_DIR
    eff_manifest = (
        manifest_path if manifest_path is not None else settings.LOCAL_MODEL_MANIFEST_PATH
    )
    eff_sig = (
        signature_path
        if signature_path is not None
        else settings.LOCAL_MODEL_MANIFEST_SIGNATURE_PATH
    )
    eff_pub = (
        public_key_path if public_key_path is not None else settings.LOCAL_MODEL_PUBLIC_KEY_PATH
    )

    should_enforce = (
        bool(enforce)
        if enforce is not None
        else bool(
            settings.AIRGAP_MODE
            or settings.LOCAL_MODEL_INTEGRITY_ENFORCED
            or eff_manifest
            or eff_models_dir
        )
    )

    if not should_enforce:
        return LocalModelBootstrapReport(enforced=False, verified=False)

    # Guarantee downstream HuggingFace/Transformers libraries operate strictly offline.
    os.environ.setdefault("HF_HUB_OFFLINE", "1")
    os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")

    if not eff_models_dir:
        raise ModelIntegrityError(
            "LOCAL_MODEL_WEIGHTS_DIR must be configured when local model integrity is enforced"
        )

    loader = LocalSafeTensorsModelLoader(
        models_dir=eff_models_dir,
        manifest_path=eff_manifest,
        public_key_path=eff_pub,
        signature_path=eff_sig,
    )
    report = loader.verify_manifest(required_models=required_models)
    return LocalModelBootstrapReport(
        enforced=True,
        verified=report.passed,
        offline_only=True,
        models_dir=report.models_dir,
        manifest_path=report.manifest_path,
        verified_models=report.verified_models,
        verified_file_count=len(report.verified_files),
    )


__all__ = [
    "ALLOWED_WEIGHT_EXTENSION",
    "FORBIDDEN_CHECKPOINT_EXTENSIONS",
    "ForbiddenCheckpointFormatError",
    "InvalidSafeTensorsFormatError",
    "LoadedSafeTensorsModel",
    "LoadedSafeTensorsWeightFile",
    "LocalModelBootstrapReport",
    "LocalSafeTensorsModelLoader",
    "MAX_SAFETENSORS_HEADER_BYTES",
    "ManifestSignatureError",
    "ManifestVerificationReport",
    "ModelChecksumMismatchError",
    "ModelIntegrityError",
    "ModelManifestEntry",
    "ModelWeightFileSpec",
    "SAFETENSORS_DTYPE_SIZES",
    "SafeTensorsHeaderInfo",
    "SafeTensorsTensorMeta",
    "SignedModelManifest",
    "VerifiedWeightFile",
    "bootstrap_local_inference_models",
    "canonical_manifest_payload",
    "compute_file_sha256",
    "sign_model_manifest",
    "validate_safetensors_binary",
    "validate_weight_extension",
    "verify_model_manifest_signature",
    "write_safetensors_file",
]
