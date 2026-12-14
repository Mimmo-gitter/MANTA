"""Export and verify M.A.N.T.A.'s authoritative OpenAPI 3.1 schema (`TASK-423-1`).

Usage:
    python backend/scripts/export_openapi.py
    python backend/scripts/export_openapi.py --check
    python backend/scripts/export_openapi.py --output docs/api/openapi.json
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys
from typing import Any

SCRIPTS_DIR = Path(__file__).resolve().parent
BACKEND_DIR = SCRIPTS_DIR.parent
REPO_ROOT = BACKEND_DIR.parent
DEFAULT_OUTPUT_PATH = REPO_ROOT / "docs" / "api" / "openapi.json"

if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.main import app  # noqa: E402

REQUIRED_OPENAPI_PATHS: tuple[str, ...] = (
    "/health",
    "/api/v1/pull-requests/{pr_id}/nudge-discord",
    "/api/v1/pull-requests/{pr_id}/nudge-slack",
    "/api/v1/pull-requests/{pr_id}/reassign-reviewer",
    "/api/v1/discord/mappings",
    "/api/v1/verification/runs",
    "/api/v1/verification/runs/{run_id}",
    "/api/v1/verification/suggestions/{suggestion_id}/verify",
    "/api/v1/projects/{project_id}/scope-alerts",
    "/api/v1/projects/{project_id}/dashboard-state",
    "/api/v1/compliance/anonymize-contributor",
    "/api/v1/webhooks/integrations/{integration_id}",
)


def generate_openapi_schema() -> dict[str, Any]:
    """Build and validate the FastAPI OpenAPI 3.1.x specification."""
    app.openapi_schema = None
    schema = app.openapi()
    version = str(schema.get("openapi", ""))
    if not version.startswith("3.1."):
        raise RuntimeError(f"Expected OpenAPI 3.1.x schema, got {version!r}")

    paths = schema.get("paths") or {}
    missing = [path for path in REQUIRED_OPENAPI_PATHS if path not in paths]
    if missing:
        raise RuntimeError(f"OpenAPI export is missing required routes: {missing}")
    return schema


def render_openapi_json(schema: dict[str, Any]) -> str:
    """Serialize OpenAPI schema deterministically for zero-diff drift checking."""
    return json.dumps(schema, indent=2, sort_keys=True, ensure_ascii=False) + "\n"


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Export or verify M.A.N.T.A. OpenAPI 3.1 schema (docs/api/openapi.json)."
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=DEFAULT_OUTPUT_PATH,
        help=f"Output file path (default: {DEFAULT_OUTPUT_PATH})",
    )
    parser.add_argument(
        "--check",
        action="store_true",
        help="Verify that the existing OpenAPI file matches the current FastAPI app without drift.",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    args = _build_parser().parse_args(argv)
    output_path: Path = args.output
    rendered = render_openapi_json(generate_openapi_schema())

    if args.check:
        if not output_path.is_file():
            print(f"[FAIL] OpenAPI file missing: {output_path}", file=sys.stderr)
            return 1
        existing = output_path.read_text(encoding="utf-8")
        if existing != rendered:
            print(
                f"[FAIL] OpenAPI schema drift detected in {output_path}. "
                "Re-run `python backend/scripts/export_openapi.py`.",
                file=sys.stderr,
            )
            return 1
        print(f"[PASS] OpenAPI 3.1 schema at {output_path} is up to date.")
        return 0

    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(rendered, encoding="utf-8")
    print(f"Exported OpenAPI 3.1 schema to {output_path} ({len(rendered)} bytes).")
    return 0


if __name__ == "__main__":
    sys.exit(main())
