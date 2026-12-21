"""Build a compact offline OSV PyPI vulnerability JSON database for the MANTA sandbox."""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import hashlib
import io
import json
from pathlib import Path
import re
import sys
from typing import Any
import urllib.request
import zipfile

LIVE_OSV_PYPI_ZIP_URL = "https://osv-vulnerabilities.storage.googleapis.com/PyPI/all.zip"
_PEP503_RE = re.compile(r"[-_.]+")


def normalize_package_name(name: str) -> str:
    """Normalize a Python package name per PEP 503."""
    return _PEP503_RE.sub("-", name.strip().lower())


def compact_advisory(record: dict[str, Any]) -> dict[str, Any]:
    """Extract compact advisory metadata without large reference URL bloat."""
    affected_packages: list[dict[str, Any]] = []
    for aff in record.get("affected") or []:
        pkg = aff.get("package") or {}
        if str(pkg.get("ecosystem", "")).lower() != "pypi":
            continue
        pkg_name = str(pkg.get("name", "")).strip()
        if not pkg_name:
            continue
        affected_packages.append(
            {
                "package": normalize_package_name(pkg_name),
                "ranges": aff.get("ranges") or [],
                "versions": aff.get("versions") or [],
            }
        )

    return {
        "id": str(record.get("id", "")),
        "aliases": [str(a) for a in (record.get("aliases") or [])],
        "modified": str(record.get("modified", "")),
        "summary": str(record.get("summary", ""))[:300],
        "severity": record.get("severity") or [],
        "affected": affected_packages,
    }


def index_advisories_by_package(records: list[dict[str, Any]]) -> dict[str, list[dict[str, Any]]]:
    """Index OSV records into `{normalized_package_name: [advisory, ...]}`."""
    by_pkg: dict[str, list[dict[str, Any]]] = {}
    for raw in records:
        if not isinstance(raw, dict):
            continue
        if raw.get("withdrawn"):
            continue
        compacted = compact_advisory(raw)
        if not compacted["id"] or not compacted["affected"]:
            continue
        seen_pkgs: set[str] = set()
        for aff in compacted["affected"]:
            pkg = aff["package"]
            if pkg in seen_pkgs:
                continue
            seen_pkgs.add(pkg)
            by_pkg.setdefault(pkg, []).append(
                {
                    "id": compacted["id"],
                    "aliases": compacted["aliases"],
                    "modified": compacted["modified"],
                    "summary": compacted["summary"],
                    "severity": compacted["severity"],
                    "ranges": aff["ranges"],
                    "versions": aff["versions"],
                }
            )

    return {
        pkg: sorted(items, key=lambda item: item["id"]) for pkg, items in sorted(by_pkg.items())
    }


def load_live_osv_pypi_records(timeout_seconds: float = 60.0) -> list[dict[str, Any]]:
    """Download and parse the official OSV PyPI vulnerability archive."""
    req = urllib.request.Request(
        LIVE_OSV_PYPI_ZIP_URL,
        headers={"User-Agent": "manta-sandbox-cve-db-builder/1.0"},
    )
    with urllib.request.urlopen(req, timeout=timeout_seconds) as resp:  # noqa: S310
        zip_bytes = resp.read()

    records: list[dict[str, Any]] = []
    with zipfile.ZipFile(io.BytesIO(zip_bytes)) as zf:
        for member in zf.namelist():
            if not member.endswith(".json"):
                continue
            with zf.open(member) as fh:
                parsed = json.loads(fh.read().decode("utf-8"))
                if isinstance(parsed, dict):
                    records.append(parsed)
    return records


def build_offline_cve_db(
    *,
    seed_path: Path,
    output_dir: Path,
    fetch_live: bool = False,
    strict_live: bool = False,
) -> dict[str, Any]:
    """Compile `/opt/cve-db/osv-pypi.json` and `/opt/cve-db/manifest.json`."""
    source_label = "seed"
    records: list[dict[str, Any]]

    if fetch_live:
        try:
            records = load_live_osv_pypi_records()
            source_label = "osv-live-pypi"
        except Exception as exc:
            if strict_live:
                raise
            print(
                f"WARNING: Live OSV fetch failed ({exc}); falling back to seed {seed_path}",
                file=sys.stderr,
            )
            records = json.loads(seed_path.read_text(encoding="utf-8"))
    else:
        records = json.loads(seed_path.read_text(encoding="utf-8"))

    indexed = index_advisories_by_package(records)
    output_dir.mkdir(parents=True, exist_ok=True)

    db_path = output_dir / "osv-pypi.json"
    db_bytes = json.dumps(indexed, separators=(",", ":"), sort_keys=True).encode("utf-8")
    db_path.write_bytes(db_bytes)
    db_sha256 = hashlib.sha256(db_bytes).hexdigest()

    advisory_count = sum(len(v) for v in indexed.values())
    manifest = {
        "schema_version": "1.0",
        "source": source_label,
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "package_count": len(indexed),
        "advisory_count": advisory_count,
        "db_file": db_path.name,
        "db_sha256": db_sha256,
    }
    manifest_path = output_dir / "manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    return manifest


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Build offline OSV PyPI JSON DB.")
    parser.add_argument(
        "--seed",
        type=Path,
        default=Path(__file__).resolve().parents[1] / "cve-db" / "osv-seed.json",
    )
    parser.add_argument("--output-dir", type=Path, required=True)
    parser.add_argument("--fetch-live", action="store_true")
    parser.add_argument("--strict-live", action="store_true")
    args = parser.parse_args(argv)

    manifest = build_offline_cve_db(
        seed_path=args.seed,
        output_dir=args.output_dir,
        fetch_live=args.fetch_live,
        strict_live=args.strict_live,
    )
    print(json.dumps(manifest))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
