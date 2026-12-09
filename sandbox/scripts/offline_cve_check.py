#!/usr/bin/env python3
"""Offline OSV PyPI vulnerability lookup CLI for read-only MANTA sandbox containers."""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import re
import sys

_PEP503_RE = re.compile(r"[-_.]+")
DEFAULT_DB_PATH = "/opt/cve-db/osv-pypi.json"


def _norm(name: str) -> str:
    return _PEP503_RE.sub("-", name.strip().lower())


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Query bundled offline OSV PyPI CVE DB.")
    parser.add_argument("--package", required=True, help="PyPI package name to inspect.")
    parser.add_argument(
        "--db-path",
        type=Path,
        default=Path(os.environ.get("MANTA_OFFLINE_CVE_DB_PATH", DEFAULT_DB_PATH)),
    )
    args = parser.parse_args(argv)

    if not args.db_path.is_file():
        print(f"ERROR: Offline CVE DB not found at {args.db_path}", file=sys.stderr)
        return 2

    db = json.loads(args.db_path.read_text(encoding="utf-8"))
    pkg = _norm(args.package)
    advisories = db.get(pkg, [])
    print(json.dumps({"package": pkg, "advisory_count": len(advisories), "advisories": advisories}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
