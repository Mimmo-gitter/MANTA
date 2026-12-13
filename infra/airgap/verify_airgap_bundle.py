#!/usr/bin/env python3
"""Offline supply-chain verification CLI for MANTA air-gapped release bundles (TASK-419-1 / US-74).

Verifies zero-WAN supply-chain invariants before `docker load` / `docker compose up`:
1. All required release components (`backend`, `web`, `sandbox`) are present.
2. Every image reference is immutably pinned with `@sha256:<64-lowercase-hex>` (never `:latest`).
3. Every image archive matches its manifest SHA-256 checksum.
4. Every image entry carries a valid offline cryptographic signature verified against `cosign.pub`
   (either via `cryptography` ECDSA/Ed25519 signature verification or `cosign verify-blob --offline`).
5. Every image ships with valid CycloneDX and SPDX JSON SBOMs matching manifest SHA-256 checksums.
"""

from __future__ import annotations

import argparse
import base64
from dataclasses import dataclass, field
import hashlib
import json
from pathlib import Path
import re
import subprocess
from typing import Any

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, ed25519

REQUIRED_IMAGES: tuple[str, ...] = ("backend", "web", "sandbox")

_PINNED_IMAGE_RE = re.compile(
    r"^(?:(?P<registry>(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?\.)+[a-zA-Z0-9-]+(?::[0-9]{1,5})?|localhost(?::[0-9]{1,5})?)/)?"
    r"(?P<repository>[a-z0-9]+(?:[._-][a-z0-9]+)*(?:/[a-z0-9]+(?:[._-][a-z0-9]+)*)*)"
    r"(?::(?P<tag>[A-Za-z0-9_][A-Za-z0-9._-]{0,127}))?"
    r"@sha256:(?P<digest>[0-9a-f]{64})$"
)


@dataclass(frozen=True)
class ImageVerificationResult:
    name: str
    image_ref: str
    passed: bool
    errors: tuple[str, ...] = ()

    def to_dict(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "image_ref": self.image_ref,
            "passed": self.passed,
            "errors": list(self.errors),
        }


@dataclass(frozen=True)
class BundleVerificationResult:
    passed: bool
    bundle_dir: str
    manifest_path: str
    images: tuple[ImageVerificationResult, ...] = ()
    errors: tuple[str, ...] = ()
    details: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return {
            "passed": self.passed,
            "bundle_dir": self.bundle_dir,
            "manifest_path": self.manifest_path,
            "errors": list(self.errors),
            "images": [img.to_dict() for img in self.images],
            "details": self.details,
        }


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(65_536), b""):
            h.update(chunk)
    return h.hexdigest()


def is_pinned_image_ref(image_ref: str) -> tuple[bool, str | None]:
    if not isinstance(image_ref, str) or not image_ref.strip():
        return False, "Image reference is empty"
    cleaned = image_ref.strip()
    if ":latest" in cleaned.lower():
        return False, f"Image reference uses forbidden mutable ':latest' tag: {cleaned!r}"
    match = _PINNED_IMAGE_RE.match(cleaned)
    if match is None:
        return False, f"Image reference must be immutably pinned with @sha256:<64hex>: {cleaned!r}"
    tag = match.group("tag")
    if tag and tag.lower() == "latest":
        return False, f"Image reference uses forbidden ':latest' tag: {cleaned!r}"
    return True, None


def canonical_signing_payload(
    *,
    name: str,
    image_ref: str,
    archive_sha256: str,
    cyclonedx_sha256: str,
    spdx_sha256: str,
) -> bytes:
    """Deterministic JSON payload signed/verified offline for each bundled image."""
    payload = {
        "schema": "manta-airgap-image-attestation/v1",
        "name": name,
        "image_ref": image_ref,
        "archive_sha256": archive_sha256,
        "cyclonedx_sha256": cyclonedx_sha256,
        "spdx_sha256": spdx_sha256,
    }
    return json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8")


def sign_payload_bytes(
    payload: bytes, private_key_pem: bytes, password: bytes | None = None
) -> bytes:
    """Sign `payload` bytes returning base64-encoded signature matching Cosign blob format."""
    key = serialization.load_pem_private_key(private_key_pem, password=password)
    if isinstance(key, ec.EllipticCurvePrivateKey):
        sig = key.sign(payload, ec.ECDSA(hashes.SHA256()))
    elif isinstance(key, ed25519.Ed25519PrivateKey):
        sig = key.sign(payload)
    else:
        raise TypeError(f"Unsupported signing key type: {type(key).__name__}")
    return base64.b64encode(sig)


def verify_payload_signature(payload: bytes, sig_bytes: bytes, public_key_pem: bytes) -> bool:
    """Verify a base64 (or raw) signature over `payload` against a PEM public key offline."""
    pub = serialization.load_pem_public_key(public_key_pem)
    raw_sig = sig_bytes.strip()
    try:
        decoded_sig = base64.b64decode(raw_sig, validate=True)
    except Exception:
        decoded_sig = raw_sig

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


def _resolve_bundle_file(bundle_dir: Path, rel_path: str) -> Path | None:
    if not isinstance(rel_path, str) or not rel_path.strip():
        return None
    root = bundle_dir.resolve()
    candidate = (root / rel_path).resolve()
    if root != candidate and root not in candidate.parents:
        return None
    return candidate


def _validate_cyclonedx_sbom(path: Path) -> list[str]:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        return [f"CycloneDX SBOM unreadable/invalid JSON ({path.name}): {exc}"]
    if not isinstance(data, dict):
        return [f"CycloneDX SBOM root must be JSON object ({path.name})"]
    if data.get("bomFormat") != "CycloneDX":
        return [f"CycloneDX SBOM missing bomFormat='CycloneDX' ({path.name})"]
    if not data.get("specVersion"):
        return [f"CycloneDX SBOM missing specVersion ({path.name})"]
    return []


def _validate_spdx_sbom(path: Path) -> list[str]:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        return [f"SPDX SBOM unreadable/invalid JSON ({path.name}): {exc}"]
    if not isinstance(data, dict):
        return [f"SPDX SBOM root must be JSON object ({path.name})"]
    spdx_ver = str(data.get("spdxVersion") or "")
    if not spdx_ver.startswith("SPDX-"):
        return [f"SPDX SBOM missing valid spdxVersion ({path.name})"]
    if not data.get("SPDXID"):
        return [f"SPDX SBOM missing SPDXID ({path.name})"]
    return []


def _verify_with_cosign_blob(
    *,
    payload_path: Path,
    signature_path: Path,
    public_key_path: Path,
    cosign_bin: str = "cosign",
) -> tuple[bool, str | None]:
    proc = subprocess.run(
        [
            cosign_bin,
            "verify-blob",
            "--offline",
            "--insecure-ignore-tlog",
            "--key",
            str(public_key_path),
            "--signature",
            str(signature_path),
            str(payload_path),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode == 0:
        return True, None
    return False, proc.stderr.strip() or proc.stdout.strip() or "cosign verify-blob failed"


def verify_airgap_bundle(
    *,
    bundle_dir: Path,
    manifest_path: Path | None = None,
    public_key_path: Path | None = None,
    required_images: tuple[str, ...] = REQUIRED_IMAGES,
    use_cosign_cli: bool = False,
    cosign_bin: str = "cosign",
) -> BundleVerificationResult:
    """Verify an air-gapped MANTA release bundle completely offline."""
    bdir = bundle_dir.resolve()
    mpath = (manifest_path or (bdir / "bundle-manifest.json")).resolve()
    pub_path = (public_key_path or (bdir / "cosign.pub")).resolve()

    top_errors: list[str] = []
    if not bdir.is_dir():
        top_errors.append(f"Bundle directory does not exist: {bdir}")
    if not mpath.is_file():
        top_errors.append(f"Bundle manifest not found: {mpath}")
    if not pub_path.is_file():
        top_errors.append(f"Public verification key not found: {pub_path}")

    if top_errors:
        return BundleVerificationResult(
            passed=False,
            bundle_dir=str(bdir),
            manifest_path=str(mpath),
            errors=tuple(top_errors),
        )

    try:
        manifest = json.loads(mpath.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        return BundleVerificationResult(
            passed=False,
            bundle_dir=str(bdir),
            manifest_path=str(mpath),
            errors=(f"Failed to parse bundle manifest: {exc}",),
        )

    try:
        pub_pem = pub_path.read_bytes()
    except OSError as exc:
        return BundleVerificationResult(
            passed=False,
            bundle_dir=str(bdir),
            manifest_path=str(mpath),
            errors=(f"Failed to read public key {pub_path}: {exc}",),
        )

    images_cfg = manifest.get("images")
    if not isinstance(images_cfg, dict) or not images_cfg:
        return BundleVerificationResult(
            passed=False,
            bundle_dir=str(bdir),
            manifest_path=str(mpath),
            errors=("Bundle manifest must define non-empty 'images' mapping",),
        )

    for req_name in required_images:
        if req_name not in images_cfg:
            top_errors.append(f"Missing required release image entry: {req_name!r}")

    image_results: list[ImageVerificationResult] = []
    for name, entry in sorted(images_cfg.items()):
        img_errors: list[str] = []
        if not isinstance(entry, dict):
            image_results.append(
                ImageVerificationResult(
                    name=str(name),
                    image_ref="",
                    passed=False,
                    errors=(f"Image entry {name!r} must be an object",),
                )
            )
            continue

        image_ref = str(entry.get("image_ref", ""))
        pin_ok, pin_err = is_pinned_image_ref(image_ref)
        if not pin_ok and pin_err:
            img_errors.append(pin_err)

        # 1. Verify image archive tarball SHA-256
        archive_rel = str(entry.get("archive_file", ""))
        expected_archive_sha = str(entry.get("archive_sha256", "")).lower()
        archive_path = _resolve_bundle_file(bdir, archive_rel)
        actual_archive_sha = ""
        if archive_path is None or not archive_path.is_file():
            img_errors.append(f"Image archive missing: {archive_rel!r}")
        else:
            actual_archive_sha = sha256_file(archive_path)
            if not expected_archive_sha or actual_archive_sha != expected_archive_sha:
                img_errors.append(
                    f"Image archive SHA-256 mismatch for {archive_rel}: "
                    f"expected {expected_archive_sha!r}, got {actual_archive_sha!r}"
                )

        # 2. Verify CycloneDX SBOM presence, checksum, and schema
        cdx_rel = str(entry.get("cyclonedx_sbom", ""))
        expected_cdx_sha = str(entry.get("cyclonedx_sha256", "")).lower()
        cdx_path = _resolve_bundle_file(bdir, cdx_rel)
        actual_cdx_sha = ""
        if cdx_path is None or not cdx_path.is_file():
            img_errors.append(f"CycloneDX SBOM missing: {cdx_rel!r}")
        else:
            actual_cdx_sha = sha256_file(cdx_path)
            if not expected_cdx_sha or actual_cdx_sha != expected_cdx_sha:
                img_errors.append(f"CycloneDX SBOM SHA-256 mismatch for {cdx_rel}")
            img_errors.extend(_validate_cyclonedx_sbom(cdx_path))

        # 3. Verify SPDX SBOM presence, checksum, and schema
        spdx_rel = str(entry.get("spdx_sbom", ""))
        expected_spdx_sha = str(entry.get("spdx_sha256", "")).lower()
        spdx_path = _resolve_bundle_file(bdir, spdx_rel)
        actual_spdx_sha = ""
        if spdx_path is None or not spdx_path.is_file():
            img_errors.append(f"SPDX SBOM missing: {spdx_rel!r}")
        else:
            actual_spdx_sha = sha256_file(spdx_path)
            if not expected_spdx_sha or actual_spdx_sha != expected_spdx_sha:
                img_errors.append(f"SPDX SBOM SHA-256 mismatch for {spdx_rel}")
            img_errors.extend(_validate_spdx_sbom(spdx_path))

        # 4. Verify offline cryptographic signature
        sig_rel = str(entry.get("signature_file", ""))
        sig_path = _resolve_bundle_file(bdir, sig_rel)
        payload_rel = str(entry.get("payload_file", ""))
        payload_path = _resolve_bundle_file(bdir, payload_rel) if payload_rel else None

        if sig_path is None or not sig_path.is_file():
            img_errors.append(f"Image signature missing (unsigned image refused): {sig_rel!r}")
        else:
            expected_payload = canonical_signing_payload(
                name=str(name),
                image_ref=image_ref,
                archive_sha256=actual_archive_sha or expected_archive_sha,
                cyclonedx_sha256=actual_cdx_sha or expected_cdx_sha,
                spdx_sha256=actual_spdx_sha or expected_spdx_sha,
            )
            if payload_path is not None:
                if not payload_path.is_file():
                    img_errors.append(f"Signed payload file missing: {payload_rel!r}")
                elif payload_path.read_bytes() != expected_payload:
                    img_errors.append(f"Signed payload mismatch for {name!r} (tampered metadata)")

            if use_cosign_cli:
                if payload_path is None or not payload_path.is_file():
                    img_errors.append("payload_file required when verifying via cosign CLI")
                else:
                    cli_ok, cli_err = _verify_with_cosign_blob(
                        payload_path=payload_path,
                        signature_path=sig_path,
                        public_key_path=pub_path,
                        cosign_bin=cosign_bin,
                    )
                    if not cli_ok:
                        img_errors.append(f"Cosign CLI offline verification failed: {cli_err}")
            else:
                try:
                    sig_ok = verify_payload_signature(
                        expected_payload, sig_path.read_bytes(), pub_pem
                    )
                except Exception as exc:
                    sig_ok = False
                    img_errors.append(f"Signature verification error: {exc}")
                if not sig_ok:
                    img_errors.append(
                        f"Offline signature verification failed for {name!r} ({image_ref})"
                    )

        image_results.append(
            ImageVerificationResult(
                name=str(name),
                image_ref=image_ref,
                passed=len(img_errors) == 0,
                errors=tuple(img_errors),
            )
        )

    all_passed = not top_errors and all(r.passed for r in image_results)
    return BundleVerificationResult(
        passed=all_passed,
        bundle_dir=str(bdir),
        manifest_path=str(mpath),
        images=tuple(image_results),
        errors=tuple(top_errors),
        details={
            "required_images": list(required_images),
            "verified_images": [r.name for r in image_results if r.passed],
        },
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Verify signed MANTA air-gapped release bundle (offline, zero WAN)."
    )
    parser.add_argument("--bundle-dir", type=Path, required=True, help="Airgap bundle directory.")
    parser.add_argument("--manifest", type=Path, default=None, help="Path to bundle-manifest.json.")
    parser.add_argument("--public-key", type=Path, default=None, help="Path to cosign.pub.")
    parser.add_argument(
        "--require-images",
        default=",".join(REQUIRED_IMAGES),
        help="Comma-separated required image keys (default: backend,web,sandbox).",
    )
    parser.add_argument(
        "--use-cosign-cli",
        action="store_true",
        help="Delegate blob signature verification to `cosign verify-blob --offline`.",
    )
    parser.add_argument("--json", action="store_true", dest="as_json", help="Emit JSON summary.")
    args = parser.parse_args(argv)

    req_imgs = tuple(s.strip() for s in args.require_images.split(",") if s.strip())
    result = verify_airgap_bundle(
        bundle_dir=args.bundle_dir,
        manifest_path=args.manifest,
        public_key_path=args.public_key,
        required_images=req_imgs,
        use_cosign_cli=args.use_cosign_cli,
    )

    if args.as_json:
        print(json.dumps(result.to_dict(), indent=2))
    else:
        status = "PASSED" if result.passed else "REJECTED"
        print(f"Air-gap bundle verification {status}: {result.manifest_path}")
        for err in result.errors:
            print(f"  - ERROR: {err}")
        for img in result.images:
            mark = "OK" if img.passed else "FAIL"
            print(f"  - [{mark}] {img.name} ({img.image_ref})")
            for err in img.errors:
                print(f"      * {err}")

    return 0 if result.passed else 1


if __name__ == "__main__":
    raise SystemExit(main())
