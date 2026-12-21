#!/usr/bin/env python3
"""Offline OSV PyPI vulnerability lookup & workspace dependency scanner for MANTA sandbox containers."""

from __future__ import annotations

import argparse
from dataclasses import dataclass
import json
import os
from pathlib import Path
import re
import sys
import tomllib
from typing import Any

_PEP503_RE = re.compile(r"[-_.]+")
_SKIP_DIRS = frozenset({".git", ".venv", "venv", "__pycache__", "node_modules", ".mypy_cache", ".ruff_cache"})
_REQ_LINE_RE = re.compile(
    r"^\s*([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]+\])?\s*(?:([~!<>=]=?|===)\s*([^\s;#,@]+)(.*)?)?$"
)
_SPEC_CLAUSE_RE = re.compile(r"(===|~=|==|!=|<=|>=|<|>)\s*([^,\s;]+)")
_PEP440_RE = re.compile(
    r"^\s*v?(?:(?P<epoch>\d+)!)?"
    r"(?P<release>\d+(?:\.\d+)*)"
    r"(?:[-_.]?(?P<pre_l>a|alpha|b|beta|rc|c|pre|preview)[-_.]?(?P<pre_n>\d*))?"
    r"(?:[-_.]?(?:post|rev|r)[-_.]?(?P<post>\d*))?"
    r"(?:[-_.]?dev[-_.]?(?P<dev>\d*))?"
    r"(?:\+[A-Za-z0-9.]+)?\s*$",
    re.IGNORECASE,
)

DEFAULT_DB_PATH = "/opt/cve-db/osv-pypi.json"


def _norm(name: str) -> str:
    return _PEP503_RE.sub("-", name.strip().lower())


def parse_pep440(version_str: str) -> tuple[Any, ...] | None:
    """Parse a PEP 440 version string into a comparable tuple (stdlib-only)."""
    cleaned = version_str.strip()
    if not cleaned or cleaned.endswith(".*"):
        cleaned = cleaned[:-2]
    match = _PEP440_RE.match(cleaned)
    if not match:
        return None

    epoch = int(match.group("epoch") or 0)
    release = tuple(int(part) for part in match.group("release").split("."))
    pre_l = match.group("pre_l")
    pre_n = match.group("pre_n")
    post = match.group("post")
    dev = match.group("dev")

    pre_map = {"a": -3, "alpha": -3, "b": -2, "beta": -2, "c": -1, "rc": -1, "pre": -1, "preview": -1}
    if dev is not None:
        dev_tag = (0, int(dev or 0))
    else:
        dev_tag = (1, 0)

    if pre_l is not None:
        pre_tag = (0, pre_map[pre_l.lower()], int(pre_n or 0))
    else:
        pre_tag = (1, 0, 0)

    if post is not None:
        post_tag = (1, int(post or 0))
    else:
        post_tag = (0, 0)

    return (epoch, release, pre_tag, post_tag, dev_tag)


def compare_pep440(a: str, b: str) -> int | None:
    """Compare two PEP 440 version strings returning -1, 0, 1, or None if unparseable."""
    pa = parse_pep440(a)
    pb = parse_pep440(b)
    if pa is None or pb is None:
        return None

    # Normalize release segment lengths for comparison (1.0 == 1.0.0)
    rel_a, rel_b = pa[1], pb[1]
    max_len = max(len(rel_a), len(rel_b))
    norm_a = (pa[0], rel_a + (0,) * (max_len - len(rel_a)), pa[2], pa[3], pa[4])
    norm_b = (pb[0], rel_b + (0,) * (max_len - len(pb)), pb[2], pb[3], pb[4])
    if norm_a < norm_b:
        return -1
    if norm_a > norm_b:
        return 1
    return 0


def _version_in_range(version_str: str, range_obj: dict[str, Any]) -> tuple[bool, str | None]:
    """Evaluate an OSV ECOSYSTEM range against `version_str`. Returns `(affected, fixed_version)`."""
    events = range_obj.get("events") or []
    if not isinstance(events, list) or not events:
        return False, None

    # Walk events sequentially; an advisory interval opens at `introduced` and closes at `fixed` or `last_affected`.
    in_interval = False
    fixed_ver: str | None = None
    matched = False

    for ev in events:
        if not isinstance(ev, dict):
            continue
        if "introduced" in ev:
            intro = str(ev["introduced"])
            if intro == "0":
                in_interval = True
            else:
                cmp_intro = compare_pep440(version_str, intro)
                if cmp_intro is not None and cmp_intro >= 0:
                    in_interval = True
                else:
                    in_interval = False
        elif "fixed" in ev:
            fix = str(ev["fixed"])
            if in_interval:
                cmp_fix = compare_pep440(version_str, fix)
                if cmp_fix is not None and cmp_fix < 0:
                    matched = True
                    fixed_ver = fix
                in_interval = False
        elif "last_affected" in ev:
            last_aff = str(ev["last_affected"])
            if in_interval:
                cmp_last = compare_pep440(version_str, last_aff)
                if cmp_last is not None and cmp_last <= 0:
                    matched = True
                in_interval = False

    if in_interval:
        matched = True

    return matched, fixed_ver


def is_version_affected(version_str: str, advisory: dict[str, Any]) -> tuple[bool, str | None]:
    """Check whether `version_str` matches an OSV advisory's `versions` or `ranges`."""
    ranges = advisory.get("ranges") or []
    has_git_fix = any(
        isinstance(rng, dict)
        and str(rng.get("type", "")).upper() == "GIT"
        and any(isinstance(ev, dict) and "fixed" in ev for ev in (rng.get("events") or []))
        for rng in ranges
    )

    explicit_versions = advisory.get("versions") or []
    for ver in explicit_versions:
        cmp_v = compare_pep440(version_str, str(ver))
        if cmp_v == 0 or str(ver).strip() == version_str.strip():
            # Try to find a fixed version in ranges for remediation context
            fix_hint = _extract_first_fixed(advisory)
            return True, fix_hint

    for rng in ranges:
        if not isinstance(rng, dict):
            continue
        rng_type = str(rng.get("type", "ECOSYSTEM")).upper()
        if rng_type not in {"ECOSYSTEM", "SEMVER"}:
            continue
        events = rng.get("events") or []
        has_upper_bound = any(
            isinstance(ev, dict) and ("fixed" in ev or "last_affected" in ev)
            for ev in events
        )
        if not has_upper_bound and has_git_fix:
            continue
        affected, fixed_ver = _version_in_range(version_str, rng)
        if affected:
            return True, fixed_ver or _extract_first_fixed(advisory)

    return False, None


def _extract_first_fixed(advisory: dict[str, Any]) -> str | None:
    for rng in advisory.get("ranges") or []:
        if not isinstance(rng, dict):
            continue
        if str(rng.get("type", "ECOSYSTEM")).upper() not in {"ECOSYSTEM", "SEMVER"}:
            continue
        for ev in rng.get("events") or []:
            if isinstance(ev, dict) and "fixed" in ev:
                return str(ev["fixed"])
    return None


@dataclass(frozen=True)
class DependencyEntry:
    file_path: str
    line: int
    package: str
    specifier: str
    candidate_version: str | None


def _extract_candidate_version(spec_tail: str) -> tuple[str, str | None]:
    """Extract specifier string and representative version for OSV matching."""
    clauses = _SPEC_CLAUSE_RE.findall(spec_tail)
    if not clauses:
        return "", None
    spec_str = ",".join(f"{op}{ver}" for op, ver in clauses)
    # Prefer exact pin (`==` / `===`), then `~=`, then lower bound `>=`
    for preferred_op in ("==", "===", "~=", ">="):
        for op, ver in clauses:
            if op == preferred_op:
                return spec_str, ver
    return spec_str, clauses[0][1]


def _parse_requirements_file(file_path: Path, workspace: Path) -> list[DependencyEntry]:
    entries: list[DependencyEntry] = []
    rel = file_path.relative_to(workspace).as_posix()
    for lineno, raw_line in enumerate(file_path.read_text(encoding="utf-8", errors="replace").splitlines(), start=1):
        stripped = raw_line.split("#", 1)[0].strip()
        if not stripped or stripped.startswith(("-r", "--", "-c", "-e", "git+", "http://", "https://")):
            continue
        # Drop environment marker `; python_version < ...`
        req_part = stripped.split(";", 1)[0].strip()
        if not req_part:
            continue
        match = _REQ_LINE_RE.match(req_part)
        if not match:
            continue
        pkg = _norm(match.group(1))
        op = match.group(2) or ""
        ver = match.group(3) or ""
        rest = match.group(4) or ""
        spec_tail = f"{op}{ver}{rest}".strip()
        spec_str, candidate_ver = _extract_candidate_version(spec_tail)
        entries.append(
            DependencyEntry(
                file_path=rel,
                line=lineno,
                package=pkg,
                specifier=spec_str,
                candidate_version=candidate_ver,
            )
        )
    return entries


def _parse_pyproject_file(file_path: Path, workspace: Path) -> list[DependencyEntry]:
    entries: list[DependencyEntry] = []
    rel = file_path.relative_to(workspace).as_posix()
    raw_text = file_path.read_text(encoding="utf-8", errors="replace")
    lines = raw_text.splitlines()
    try:
        parsed = tomllib.loads(raw_text)
    except tomllib.TOMLDecodeError:
        return entries

    project_tbl = parsed.get("project")
    if not isinstance(project_tbl, dict):
        return entries

    raw_deps: list[str] = []
    deps = project_tbl.get("dependencies")
    if isinstance(deps, list):
        raw_deps.extend(str(item) for item in deps if isinstance(item, str))
    opt_deps = project_tbl.get("optional-dependencies")
    if isinstance(opt_deps, dict):
        for group_items in opt_deps.values():
            if isinstance(group_items, list):
                raw_deps.extend(str(item) for item in group_items if isinstance(item, str))

    for dep_str in raw_deps:
        req_part = dep_str.split(";", 1)[0].strip()
        match = _REQ_LINE_RE.match(req_part)
        if not match:
            continue
        pkg = _norm(match.group(1))
        op = match.group(2) or ""
        ver = match.group(3) or ""
        rest = match.group(4) or ""
        spec_tail = f"{op}{ver}{rest}".strip()
        spec_str, candidate_ver = _extract_candidate_version(spec_tail)

        # Locate exact 1-based line containing this requirement string
        found_line = 1
        for idx, line in enumerate(lines, start=1):
            if dep_str in line or (match.group(1) in line and (ver in line if ver else True)):
                found_line = idx
                break

        entries.append(
            DependencyEntry(
                file_path=rel,
                line=found_line,
                package=pkg,
                specifier=spec_str,
                candidate_version=candidate_ver,
            )
        )
    return entries


def discover_dependency_files(workspace: Path, explicit_files: list[str] | None = None) -> list[Path]:
    """Find dependency manifests inside `workspace` without leaving workspace boundaries."""
    ws_resolved = workspace.resolve()
    if explicit_files:
        selected: list[Path] = []
        for rel in explicit_files:
            candidate = (ws_resolved / rel).resolve()
            if ws_resolved == candidate or ws_resolved in candidate.parents:
                if candidate.is_file():
                    selected.append(candidate)
        return sorted(set(selected))

    discovered: list[Path] = []
    for root, dirs, files in os.walk(ws_resolved):
        dirs[:] = sorted(d for d in dirs if d not in _SKIP_DIRS)
        root_path = Path(root)
        for fname in sorted(files):
            lower = fname.lower()
            if (
                lower == "pyproject.toml"
                or (lower.startswith("requirements") and lower.endswith(".txt"))
                or (lower.startswith("constraints") and lower.endswith(".txt"))
            ):
                discovered.append(root_path / fname)
    return sorted(discovered)


def scan_workspace_dependencies(
    *,
    workspace: Path,
    db_path: Path,
    explicit_files: list[str] | None = None,
) -> dict[str, Any]:
    """Scan dependency manifests in `workspace` against the bundled offline OSV JSON DB."""
    db: dict[str, list[dict[str, Any]]] = json.loads(db_path.read_text(encoding="utf-8"))
    dep_files = discover_dependency_files(workspace, explicit_files=explicit_files)

    entries: list[DependencyEntry] = []
    for fpath in dep_files:
        if fpath.name.lower() == "pyproject.toml":
            entries.extend(_parse_pyproject_file(fpath, workspace.resolve()))
        else:
            entries.extend(_parse_requirements_file(fpath, workspace.resolve()))

    findings: list[dict[str, Any]] = []
    for entry in entries:
        advisories = db.get(entry.package, [])
        if not advisories or not entry.candidate_version:
            continue
        for adv in advisories:
            if adv.get("withdrawn"):
                continue
            affected, fixed_ver = is_version_affected(entry.candidate_version, adv)
            if not affected:
                continue
            sev_list = adv.get("severity") or []
            sev_score = (
                str(sev_list[0].get("score", "UNKNOWN"))
                if sev_list and isinstance(sev_list[0], dict)
                else "UNKNOWN"
            )
            findings.append(
                {
                    "file": entry.file_path,
                    "line": entry.line,
                    "package": entry.package,
                    "specifier": entry.specifier,
                    "installed_or_pinned_version": entry.candidate_version,
                    "advisory_id": str(adv.get("id", "")),
                    "cve_ids": [str(a) for a in (adv.get("aliases") or [])],
                    "fixed_version": fixed_ver,
                    "severity": sev_score,
                    "summary": str(adv.get("summary", "")),
                }
            )

    return {
        "scanned_files": [p.relative_to(workspace.resolve()).as_posix() for p in dep_files],
        "checked_packages": len(entries),
        "db_path": str(db_path),
        "findings": findings,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Query bundled offline OSV PyPI CVE DB.")
    mode_group = parser.add_mutually_exclusive_group(required=True)
    mode_group.add_argument("--package", help="Single PyPI package name to inspect.")
    mode_group.add_argument(
        "--workspace",
        type=Path,
        help="Workspace directory to scan for requirements/pyproject dependency CVEs.",
    )
    parser.add_argument(
        "--files",
        nargs="*",
        default=None,
        help="Optional workspace-relative dependency files to scan when using --workspace.",
    )
    parser.add_argument(
        "--db-path",
        type=Path,
        default=Path(os.environ.get("MANTA_OFFLINE_CVE_DB_PATH", DEFAULT_DB_PATH)),
    )
    args = parser.parse_args(argv)

    if not args.db_path.is_file():
        print(f"ERROR: Offline CVE DB not found at {args.db_path}", file=sys.stderr)
        return 2

    if args.package:
        try:
            db = json.loads(args.db_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            print(f"ERROR: Failed to parse offline CVE DB {args.db_path}: {exc}", file=sys.stderr)
            return 2
        pkg = _norm(args.package)
        advisories = db.get(pkg, [])
        print(json.dumps({"package": pkg, "advisory_count": len(advisories), "advisories": advisories}))
        return 0

    ws = args.workspace
    if not ws.exists() or not ws.is_dir():
        print(f"ERROR: Workspace directory not found: {ws}", file=sys.stderr)
        return 2

    try:
        report = scan_workspace_dependencies(
            workspace=ws,
            db_path=args.db_path,
            explicit_files=args.files,
        )
    except (OSError, json.JSONDecodeError) as exc:
        print(f"ERROR: Failed to scan workspace against offline CVE DB: {exc}", file=sys.stderr)
        return 2

    print(json.dumps(report))
    return 1 if report["findings"] else 0


if __name__ == "__main__":
    raise SystemExit(main())
