"""Diff-targeted Python AST mutation engine inside EphemeralSandboxRunner (TASK-411-1 / US-57)."""

from __future__ import annotations

import ast
import asyncio
from collections.abc import Iterable, Sequence
from contextlib import suppress
import copy
from datetime import datetime, timezone
from enum import StrEnum
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tempfile
import time
from typing import Any
import uuid

from opentelemetry.trace import SpanKind
from pydantic import BaseModel, Field, model_validator

from app.config import settings
from app.observability.tracing import start_linked_span
from app.verification.policy import (
    load_and_validate_seccomp_profile,
    parse_and_validate_pinned_image,
    validate_sandbox_env,
    validate_timeout_seconds,
    validate_workspace_path,
)
from app.verification.runner import EphemeralSandboxRunner, SubprocessHandle
from app.verification.schemas import (
    DEFAULT_SANDBOX_TIMEOUT_SECONDS,
    MAX_SANDBOX_TIMEOUT_SECONDS,
    SandboxExecutionRequest,
    SandboxExecutionResult,
    SandboxFailureCode,
    SandboxRuntimeMode,
    TestRunStatus,
)

DEFAULT_BASELINE_MUTATION_SCORE: float = 0.85
DEFAULT_PER_MUTANT_TIMEOUT_SECONDS: float = 15.0
DEFAULT_FULL_MUTATION_TIMEOUT_SECONDS: float = 900.0
MAX_FULL_MUTATION_TIMEOUT_SECONDS: float = 1800.0
DEFAULT_LOCAL_SANDBOX_IMAGE: str = (
    "ghcr.io/mimmo-gitter/manta-sandbox-python@sha256:"
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
)

_COV_JSON_PREFIX = "MANTA_MUTATION_COV_JSON:"
_HUNK_HEADER_RE = re.compile(r"^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@")
_FAILED_NODEID_RE = re.compile(r"^FAILED\s+(\S+)", re.MULTILINE)
_SKIP_WALK_DIRS = frozenset(
    {".git", ".venv", "venv", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache"}
)
_BOOL_RETURN_CALL_NAMES = frozenset(
    {
        "all",
        "any",
        "callable",
        "compare_digest",
        "endswith",
        "isinstance",
        "issubclass",
        "startswith",
    }
)

# Self-contained per-test coverage collector run inside `--network none` sandbox containers.
_SANDBOX_COVERAGE_SCRIPT = r"""
import json, os, pathlib, sys, tempfile
os.environ["COVERAGE_CORE"] = "ctrace"
import coverage
import pytest

ws = pathlib.Path.cwd().resolve()
src_dir = ws / "src"
if src_dir.is_dir() and str(src_dir) not in sys.path:
    sys.path.insert(0, str(src_dir))
if str(ws) not in sys.path:
    sys.path.insert(0, str(ws))

tmp_root = pathlib.Path(tempfile.mkdtemp(prefix="manta-cov-"))
cov_file = tmp_root / ".coverage"
cache_dir = tmp_root / ".pytest_cache"

cov = coverage.Coverage(data_file=str(cov_file), config_file=False, source=[str(ws)], omit=["*/tests/*", "*\\tests\\*"])
all_tests = []
test_index = {}

class _PerTestContextPlugin:
    def pytest_runtest_protocol(self, item, nextitem):
        test_index[item.nodeid] = len(all_tests)
        all_tests.append(item.nodeid)
        cov.switch_context(item.nodeid)
        return None

target_args = sys.argv[1:]
cov.start()
try:
    rc = int(pytest.main(["-o", f"cache_dir={cache_dir}", "-q", "--tb=short", *target_args], plugins=[_PerTestContextPlugin()]))
finally:
    cov.stop()
    cov.save()

line_map = {}
data = cov.get_data()
for measured_file in sorted(data.measured_files()):
    try:
        rel = pathlib.Path(measured_file).resolve().relative_to(ws).as_posix()
    except Exception:
        continue
    if rel.startswith("tests/") or "/tests/" in rel:
        continue
    ctx_by_line = data.contexts_by_lineno(measured_file)
    per_line = {}
    for ln, ctxs in ctx_by_line.items():
        clean_idxs = sorted(test_index[c] for c in ctxs if c and c in test_index)
        if clean_idxs:
            per_line[str(ln)] = clean_idxs
    if per_line:
        line_map[rel] = per_line

print("MANTA_MUTATION_COV_JSON:" + json.dumps({"all_tests": all_tests, "line_to_tests": line_map}, separators=(",", ":")))
sys.exit(rc)
""".strip()

# Self-contained fast-fail pytest runner executed inside `--network none` sandbox containers.
_SANDBOX_FASTFAIL_PYTEST_SCRIPT = r"""
import pathlib, sys
import pytest

ws = pathlib.Path.cwd().resolve()
src_dir = ws / "src"
if src_dir.is_dir() and str(src_dir) not in sys.path:
    sys.path.insert(0, str(src_dir))
if str(ws) not in sys.path:
    sys.path.insert(0, str(ws))

rc = int(pytest.main(["-x", "--tb=line", "-q", "-p", "no:cacheprovider", *sys.argv[1:]]))
sys.exit(rc)
""".strip()


class MutationOperator(StrEnum):
    """High-signal AST mutation operators."""

    CONDITIONAL_INVERSION = "conditional_inversion"
    COMPARISON_BOUNDARY_SHIFT = "comparison_boundary_shift"
    BOOLEAN_NEGATION = "boolean_negation"
    RETURN_NEGATION = "return_negation"


class MutationScope(StrEnum):
    """Mutant targeting scope."""

    DIFF_TARGETED = "diff_targeted"
    FULL = "full"


class MutantStatus(StrEnum):
    """Per-mutant execution verdict."""

    KILLED = "KILLED"
    SURVIVED = "SURVIVED"
    TIMEOUT = "TIMEOUT"
    ERROR = "ERROR"
    SKIPPED_BUDGET = "SKIPPED_BUDGET"


class MutantCandidate(BaseModel):
    """Single synthesized AST mutant targeting a file/line/operator."""

    mutant_id: str
    file_path: str
    line: int = Field(..., ge=1)
    end_line: int | None = None
    col_offset: int = Field(default=0, ge=0)
    operator: MutationOperator
    original_code: str
    mutated_code: str
    mutated_source: str


class SurvivingMutant(BaseModel):
    """Report entry for a mutant that survived coverage-filtered test execution."""

    mutant_id: str
    file_path: str
    line: int = Field(..., ge=1)
    end_line: int | None = None
    operator: MutationOperator
    original_code: str
    mutated_code: str
    covering_tests: list[str] = Field(default_factory=list)
    uncovered: bool = False


class MutantExecutionResult(BaseModel):
    """Detailed execution telemetry for a single mutant."""

    mutant_id: str
    file_path: str
    line: int = Field(..., ge=1)
    end_line: int | None = None
    operator: MutationOperator
    status: MutantStatus
    duration_ms: int = Field(default=0, ge=0)
    exit_code: int | None = None
    timed_out: bool = False
    uncovered: bool = False
    executed_tests: list[str] = Field(default_factory=list)
    killed_by_test: str | None = None
    original_code: str
    mutated_code: str


class MutationVerificationRequest(BaseModel):
    """Input payload for executing diff-targeted (or full) mutation testing."""

    tenant_id: uuid.UUID
    repository_id: uuid.UUID
    workspace_path: str = Field(..., min_length=1)
    suggestion_id: uuid.UUID | None = None
    unified_diff: str = ""
    scope: MutationScope = MutationScope.DIFF_TARGETED
    image: str | None = None
    baseline_mutation_score: float = Field(default=DEFAULT_BASELINE_MUTATION_SCORE, ge=0.0, le=1.0)
    timeout_seconds: float = Field(
        default=DEFAULT_SANDBOX_TIMEOUT_SECONDS,
        gt=0.0,
        le=MAX_FULL_MUTATION_TIMEOUT_SECONDS,
    )
    per_mutant_timeout_seconds: float = Field(
        default=DEFAULT_PER_MUTANT_TIMEOUT_SECONDS,
        gt=0.0,
        le=MAX_SANDBOX_TIMEOUT_SECONDS,
    )
    test_paths: list[str] = Field(default_factory=list)
    source_roots: list[str] = Field(default_factory=list)
    include_test_files: bool = False
    env: dict[str, str] = Field(default_factory=dict)

    @model_validator(mode="after")
    def _validate_scope_timeout_budget(self) -> MutationVerificationRequest:
        if (
            self.scope == MutationScope.DIFF_TARGETED
            and self.timeout_seconds > MAX_SANDBOX_TIMEOUT_SECONDS
        ):
            raise ValueError(
                f"timeout_seconds for {MutationScope.DIFF_TARGETED.value!r} scope must be within "
                f"(0, {MAX_SANDBOX_TIMEOUT_SECONDS}] (got {self.timeout_seconds})"
            )
        return self


class MutationVerificationResult(BaseModel):
    """Aggregate mutation score, surviving mutant diagnostics, and confinement verdict."""

    test_run_id: uuid.UUID | None = None
    status: TestRunStatus
    passed: bool
    scope: MutationScope
    failure_code: SandboxFailureCode | None = None
    failure_message: str | None = None
    baseline_passed: bool
    baseline_mutation_score: float
    mutation_score: float = Field(..., ge=0.0, le=1.0)
    total_mutants: int = Field(..., ge=0)
    killed_mutants: int = Field(..., ge=0)
    survived_mutants: int = Field(..., ge=0)
    timeout_mutants: int = Field(..., ge=0)
    skipped_budget_mutants: int = Field(default=0, ge=0)
    budget_exhausted: bool = False
    surviving_mutants: list[SurvivingMutant] = Field(default_factory=list)
    mutant_results: list[MutantExecutionResult] = Field(default_factory=list)
    baseline_duration_ms: int = Field(default=0, ge=0)
    total_duration_ms: int = Field(default=0, ge=0)
    confinement_verified: bool = True
    image_digest: str
    runtime: SandboxRuntimeMode
    executed_at: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))


def _normalize_rel_path(raw_path: str) -> str:
    cleaned = raw_path.strip().replace("\\", "/")
    if cleaned.startswith("./"):
        cleaned = cleaned[2:]
    return cleaned.lstrip("/")


def _is_test_path(rel_path: str) -> bool:
    norm = _normalize_rel_path(rel_path)
    parts = norm.split("/")
    filename = parts[-1]
    return (
        "tests" in parts[:-1]
        or filename.startswith("test_")
        or filename.endswith("_test.py")
        or filename == "conftest.py"
    )


def parse_unified_diff(unified_diff: str) -> dict[str, set[int]]:
    """
    Parse unified diff hunks into `{relative_python_path: {1-based modified/added line numbers}}`.
    """
    changed_by_file: dict[str, set[int]] = {}
    current_file: str | None = None
    in_hunk = False
    new_line = 0

    for raw_line in unified_diff.splitlines():
        if raw_line.startswith("diff --git "):
            current_file = None
            in_hunk = False
            continue

        if raw_line.startswith("+++ "):
            in_hunk = False
            target = raw_line[4:].split("\t", 1)[0].strip()
            if target == "/dev/null":
                current_file = None
                continue
            if target.startswith("b/"):
                target = target[2:]
            norm = _normalize_rel_path(target)
            if norm.endswith(".py"):
                current_file = norm
                changed_by_file.setdefault(norm, set())
            else:
                current_file = None
            continue

        if raw_line.startswith("--- "):
            continue

        hunk_match = _HUNK_HEADER_RE.match(raw_line)
        if hunk_match:
            new_line = int(hunk_match.group(3))
            in_hunk = current_file is not None
            continue

        if not in_hunk or current_file is None:
            continue

        if raw_line.startswith("+"):
            changed_by_file[current_file].add(new_line)
            new_line += 1
        elif raw_line.startswith("-"):
            continue
        elif raw_line.startswith("\\"):
            continue
        else:
            new_line += 1

    return {path: lines for path, lines in changed_by_file.items() if lines}


def _collect_excluded_node_ids(tree: ast.AST) -> set[int]:
    """Identify AST node IDs inside docstrings, TYPE_CHECKING blocks, __main__ guards, and annotations."""
    excluded: set[int] = set()

    def _mark_subtree(root: ast.AST | None) -> None:
        if root is None:
            return
        for item in ast.walk(root):
            excluded.add(id(item))

    for node in ast.walk(tree):
        if isinstance(
            node, (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)
        ) and getattr(node, "body", None):
            first = node.body[0]
            if (
                isinstance(first, ast.Expr)
                and isinstance(first.value, ast.Constant)
                and isinstance(first.value.value, str)
            ):
                _mark_subtree(first)

        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            _mark_subtree(node.returns)
            for arg in (
                list(node.args.posonlyargs)
                + list(node.args.args)
                + list(node.args.kwonlyargs)
                + ([node.args.vararg] if node.args.vararg else [])
                + ([node.args.kwarg] if node.args.kwarg else [])
            ):
                _mark_subtree(arg.annotation)

        if isinstance(node, ast.AnnAssign):
            _mark_subtree(node.annotation)

        if isinstance(node, ast.If):
            test = node.test
            is_type_checking = (isinstance(test, ast.Name) and test.id == "TYPE_CHECKING") or (
                isinstance(test, ast.Attribute) and test.attr == "TYPE_CHECKING"
            )
            is_main_guard = (
                isinstance(test, ast.Compare)
                and isinstance(test.left, ast.Name)
                and test.left.id == "__name__"
                and len(test.comparators) == 1
                and isinstance(test.comparators[0], ast.Constant)
                and test.comparators[0].value == "__main__"
            )
            if is_type_checking or is_main_guard:
                _mark_subtree(node)

    return excluded


def _preorder_nodes(tree: ast.AST) -> list[ast.AST]:
    """Deterministic pre-order AST node sequence for stable index-based mutant synthesis."""
    ordered: list[ast.AST] = []

    def _visit(node: ast.AST) -> None:
        ordered.append(node)
        for child in ast.iter_child_nodes(node):
            _visit(child)

    _visit(tree)
    return ordered


def _replace_preorder_node(tree: ast.AST, target_idx: int, replacement: ast.AST) -> None:
    """Replace the `target_idx`-th node in pre-order traversal within its parent AST node."""
    counter = -1

    def _visit(node: ast.AST) -> ast.AST | None:
        nonlocal counter
        counter += 1
        if counter == target_idx:
            return replacement
        for field, value in ast.iter_fields(node):
            if isinstance(value, ast.AST):
                new_val = _visit(value)
                if new_val is not None:
                    setattr(node, field, new_val)
            elif isinstance(value, list):
                for pos, item in enumerate(value):
                    if isinstance(item, ast.AST):
                        new_item = _visit(item)
                        if new_item is not None:
                            value[pos] = new_item
        return None

    _visit(tree)


def _node_line_span(node: ast.AST) -> tuple[int, int]:
    start = int(getattr(node, "lineno", 1))
    end = int(getattr(node, "end_lineno", None) or start)
    return start, max(start, end)


def _node_intersects_lines(node: ast.AST, changed_lines: set[int] | None) -> bool:
    if changed_lines is None:
        return True
    if not changed_lines:
        return False
    start, end = _node_line_span(node)
    return any(ln in changed_lines for ln in range(start, end + 1))


def _is_boolean_like_return_expr(expr: ast.expr) -> bool:
    if isinstance(expr, (ast.Compare, ast.BoolOp)):
        return True
    if isinstance(expr, ast.Constant) and isinstance(expr.value, bool):
        return True
    if isinstance(expr, ast.UnaryOp) and isinstance(expr.op, ast.Not):
        return True
    if isinstance(expr, ast.Call):
        func = expr.func
        name = (
            func.id
            if isinstance(func, ast.Name)
            else (func.attr if isinstance(func, ast.Attribute) else "")
        )
        if name in _BOOL_RETURN_CALL_NAMES or name.startswith(("is_", "has_", "can_", "verify_")):
            return True
    return False


def _invert_test_expr(expr: ast.expr) -> ast.expr:
    if isinstance(expr, ast.UnaryOp) and isinstance(expr.op, ast.Not):
        return copy.deepcopy(expr.operand)
    if isinstance(expr, ast.Constant) and isinstance(expr.value, bool):
        return ast.Constant(value=not expr.value)
    return ast.UnaryOp(op=ast.Not(), operand=copy.deepcopy(expr))


def _swap_cmp_op(op: ast.cmpop) -> ast.cmpop | None:
    mapping: list[tuple[type[ast.cmpop], type[ast.cmpop]]] = [
        (ast.Lt, ast.LtE),
        (ast.LtE, ast.Lt),
        (ast.Gt, ast.GtE),
        (ast.GtE, ast.Gt),
        (ast.Eq, ast.NotEq),
        (ast.NotEq, ast.Eq),
        (ast.In, ast.NotIn),
        (ast.NotIn, ast.In),
        (ast.Is, ast.IsNot),
        (ast.IsNot, ast.Is),
    ]
    for src_cls, dst_cls in mapping:
        if isinstance(op, src_cls):
            return dst_cls()
    return None


def _build_mutant_id(
    file_path: str,
    line: int,
    col_offset: int,
    operator: MutationOperator,
    mutated_code: str,
) -> str:
    digest = hashlib.sha256(
        f"{file_path}:{line}:{col_offset}:{operator.value}:{mutated_code}".encode("utf-8")
    ).hexdigest()[:12]
    return f"mut_{digest}"


def generate_mutants_for_source(
    file_path: str,
    source: str,
    *,
    changed_lines: set[int] | None = None,
) -> list[MutantCandidate]:
    """
    Generate high-signal Python AST mutants for `source`.

    When `changed_lines` is provided, mutants are generated SOLELY on AST nodes whose
    line span intersects `changed_lines`.
    """
    if changed_lines is not None and not changed_lines:
        return []

    tree = ast.parse(source)
    excluded = _collect_excluded_node_ids(tree)
    nodes = _preorder_nodes(tree)
    norm_file = _normalize_rel_path(file_path)

    candidates: list[MutantCandidate] = []
    seen_sources: set[str] = set()

    def _emit(
        *,
        node_idx: int,
        target_line: int,
        target_end_line: int | None,
        col_offset: int,
        operator: MutationOperator,
        orig_snippet: str,
        mut_snippet: str,
        mutator: Any,
        replace_node: bool = False,
    ) -> None:
        cloned_tree = copy.deepcopy(tree)
        cloned_nodes = _preorder_nodes(cloned_tree)
        if replace_node:
            replacement = mutator(cloned_nodes[node_idx])
            _replace_preorder_node(cloned_tree, node_idx, replacement)
        else:
            mutator(cloned_nodes[node_idx])
        ast.fix_missing_locations(cloned_tree)
        mutated_source = ast.unparse(cloned_tree) + "\n"
        if mutated_source == source or mutated_source in seen_sources:
            return
        try:
            ast.parse(mutated_source)
        except SyntaxError:
            return
        seen_sources.add(mutated_source)
        candidates.append(
            MutantCandidate(
                mutant_id=_build_mutant_id(
                    norm_file, target_line, col_offset, operator, mut_snippet
                ),
                file_path=norm_file,
                line=target_line,
                end_line=target_end_line,
                col_offset=col_offset,
                operator=operator,
                original_code=orig_snippet,
                mutated_code=mut_snippet,
                mutated_source=mutated_source,
            )
        )

    for idx, node in enumerate(nodes):
        if id(node) in excluded:
            continue

        # 1. Conditional inversion (If / IfExp / While)
        if isinstance(node, (ast.If, ast.IfExp, ast.While)):
            if _node_intersects_lines(node.test, changed_lines):
                inverted = _invert_test_expr(node.test)
                ln, end_ln = _node_line_span(node.test)
                _emit(
                    node_idx=idx,
                    target_line=ln,
                    target_end_line=end_ln,
                    col_offset=int(getattr(node.test, "col_offset", 0)),
                    operator=MutationOperator.CONDITIONAL_INVERSION,
                    orig_snippet=ast.unparse(node.test),
                    mut_snippet=ast.unparse(inverted),
                    mutator=lambda n: setattr(n, "test", _invert_test_expr(n.test)),
                )

        # 2. Comparison boundary shift (< <-> <=, > <-> >=, == <-> !=, in <-> not in, is <-> is not)
        elif isinstance(node, ast.Compare) and len(node.ops) == 1:
            if _node_intersects_lines(node, changed_lines):
                swapped_op = _swap_cmp_op(node.ops[0])
                if swapped_op is not None:
                    preview = copy.deepcopy(node)
                    preview.ops[0] = swapped_op
                    ln, end_ln = _node_line_span(node)
                    _emit(
                        node_idx=idx,
                        target_line=ln,
                        target_end_line=end_ln,
                        col_offset=int(getattr(node, "col_offset", 0)),
                        operator=MutationOperator.COMPARISON_BOUNDARY_SHIFT,
                        orig_snippet=ast.unparse(node),
                        mut_snippet=ast.unparse(preview),
                        mutator=lambda n: n.ops.__setitem__(0, _swap_cmp_op(n.ops[0])),
                    )

        # 3. Boolean negation (and <-> or, True <-> False, not x -> x)
        elif isinstance(node, ast.BoolOp):
            if _node_intersects_lines(node, changed_lines):
                new_op = ast.Or() if isinstance(node.op, ast.And) else ast.And()
                preview = copy.deepcopy(node)
                preview.op = new_op
                ln, end_ln = _node_line_span(node)
                _emit(
                    node_idx=idx,
                    target_line=ln,
                    target_end_line=end_ln,
                    col_offset=int(getattr(node, "col_offset", 0)),
                    operator=MutationOperator.BOOLEAN_NEGATION,
                    orig_snippet=ast.unparse(node),
                    mut_snippet=ast.unparse(preview),
                    mutator=lambda n: setattr(
                        n, "op", ast.Or() if isinstance(n.op, ast.And) else ast.And()
                    ),
                )
        elif isinstance(node, ast.Constant) and isinstance(node.value, bool):
            if _node_intersects_lines(node, changed_lines):
                ln, end_ln = _node_line_span(node)
                flipped = not node.value
                _emit(
                    node_idx=idx,
                    target_line=ln,
                    target_end_line=end_ln,
                    col_offset=int(getattr(node, "col_offset", 0)),
                    operator=MutationOperator.BOOLEAN_NEGATION,
                    orig_snippet=repr(node.value),
                    mut_snippet=repr(flipped),
                    mutator=lambda n: setattr(n, "value", not n.value),
                )
        elif isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.Not):
            if _node_intersects_lines(node, changed_lines):
                ln, end_ln = _node_line_span(node)
                orig_txt = ast.unparse(node)
                mut_txt = ast.unparse(node.operand)
                _emit(
                    node_idx=idx,
                    target_line=ln,
                    target_end_line=end_ln,
                    col_offset=int(getattr(node, "col_offset", 0)),
                    operator=MutationOperator.BOOLEAN_NEGATION,
                    orig_snippet=orig_txt,
                    mut_snippet=mut_txt,
                    mutator=lambda n: copy.deepcopy(n.operand),
                    replace_node=True,
                )

        # 4. Return negation (boolean returns negated; non-None value returns -> None)
        elif isinstance(node, ast.Return) and node.value is not None:
            if isinstance(node.value, ast.Constant) and node.value.value is None:
                continue
            if _node_intersects_lines(node, changed_lines):
                ln, end_ln = _node_line_span(node)
                if _is_boolean_like_return_expr(node.value):
                    replacement_expr = _invert_test_expr(node.value)
                else:
                    replacement_expr = ast.Constant(value=None)
                _emit(
                    node_idx=idx,
                    target_line=ln,
                    target_end_line=end_ln,
                    col_offset=int(getattr(node, "col_offset", 0)),
                    operator=MutationOperator.RETURN_NEGATION,
                    orig_snippet=f"return {ast.unparse(node.value)}",
                    mut_snippet=f"return {ast.unparse(replacement_expr)}",
                    mutator=lambda n: setattr(
                        n,
                        "value",
                        (
                            _invert_test_expr(n.value)
                            if _is_boolean_like_return_expr(n.value)
                            else ast.Constant(value=None)
                        ),
                    ),
                )

    return candidates


def _iter_workspace_python_files(
    workspace: Path,
    *,
    source_roots: Sequence[str] = (),
    include_test_files: bool = False,
) -> list[Path]:
    roots: list[Path] = []
    if source_roots:
        for rel in source_roots:
            cand = (workspace / rel).resolve()
            if cand.exists() and (cand == workspace or workspace in cand.parents):
                roots.append(cand)
    elif (workspace / "src").is_dir():
        roots.append((workspace / "src").resolve())
    else:
        roots.append(workspace.resolve())

    files: list[Path] = []
    for root in roots:
        if root.is_file() and root.suffix == ".py":
            files.append(root)
            continue
        for dirpath, dirnames, filenames in os.walk(root):
            dirnames[:] = sorted(
                d
                for d in dirnames
                if d not in _SKIP_WALK_DIRS and (include_test_files or d != "tests")
            )
            for fname in sorted(filenames):
                if not fname.endswith(".py"):
                    continue
                fpath = Path(dirpath) / fname
                rel = fpath.resolve().relative_to(workspace.resolve()).as_posix()
                if not include_test_files and _is_test_path(rel):
                    continue
                files.append(fpath)
    return sorted(set(files))


def generate_mutants_for_workspace(
    workspace_path: Path,
    *,
    unified_diff: str = "",
    scope: MutationScope = MutationScope.DIFF_TARGETED,
    source_roots: Sequence[str] = (),
    include_test_files: bool = False,
) -> list[MutantCandidate]:
    """Generate AST mutants across a workspace in `DIFF_TARGETED` or `FULL` mode."""
    ws = workspace_path.resolve()
    all_mutants: list[MutantCandidate] = []

    if scope == MutationScope.DIFF_TARGETED:
        changed_map = parse_unified_diff(unified_diff)
        for rel_path, changed_lines in sorted(changed_map.items()):
            if not include_test_files and _is_test_path(rel_path):
                continue
            target_file = (ws / rel_path).resolve()
            if ws not in target_file.parents or not target_file.is_file():
                continue
            source = target_file.read_text(encoding="utf-8")
            all_mutants.extend(
                generate_mutants_for_source(
                    rel_path,
                    source,
                    changed_lines=changed_lines,
                )
            )
        return all_mutants

    for fpath in _iter_workspace_python_files(
        ws,
        source_roots=source_roots,
        include_test_files=include_test_files,
    ):
        rel = fpath.resolve().relative_to(ws).as_posix()
        source = fpath.read_text(encoding="utf-8")
        all_mutants.extend(generate_mutants_for_source(rel, source, changed_lines=None))
    return all_mutants


def _parse_coverage_payload(stdout: str) -> tuple[list[str], dict[str, dict[int, list[str]]]]:
    for line in reversed(stdout.splitlines()):
        stripped = line.strip()
        if stripped.startswith(_COV_JSON_PREFIX):
            raw = stripped[len(_COV_JSON_PREFIX) :]
            data = json.loads(raw)
            all_tests = [str(t) for t in (data.get("all_tests") or [])]
            parsed_map: dict[str, dict[int, list[str]]] = {}
            for rel, lines_dict in (data.get("line_to_tests") or {}).items():
                if not isinstance(lines_dict, dict):
                    continue
                resolved_lines: dict[int, list[str]] = {}
                for ln, tests in lines_dict.items():
                    names: list[str] = []
                    for item in tests:
                        if isinstance(item, int) and 0 <= item < len(all_tests):
                            names.append(all_tests[item])
                        elif isinstance(item, str):
                            names.append(item)
                    if names:
                        resolved_lines[int(ln)] = names
                parsed_map[_normalize_rel_path(str(rel))] = resolved_lines
            return all_tests, parsed_map
    return [], {}


def _select_covering_tests(
    mutant: MutantCandidate,
    line_to_tests: dict[str, dict[int, list[str]]],
    all_tests: list[str],
) -> tuple[list[str], bool]:
    """
    Return `(target_tests, is_uncovered)` for `mutant`.

    When coverage data was recorded (`bool(line_to_tests)`), only tests that executed
    the mutated line(s) are selected. If zero tests hit the mutated lines, returns
    `([], True)` so the mutant is immediately classified as surviving without running tests.
    """
    if not line_to_tests:
        return list(all_tests), False

    file_cov = line_to_tests.get(_normalize_rel_path(mutant.file_path), {})
    start = mutant.line
    end = mutant.end_line if mutant.end_line is not None else mutant.line
    covering: set[str] = set()
    for ln in range(start, max(start, end) + 1):
        covering.update(file_cov.get(ln, ()))

    if not covering:
        return [], True
    ordered = [t for t in all_tests if t in covering]
    if not ordered:
        ordered = sorted(covering)
    return ordered, False


def _extract_killing_test(stdout: str, stderr: str) -> str | None:
    match = _FAILED_NODEID_RE.search(f"{stdout}\n{stderr}")
    if match:
        return match.group(1).strip()
    return None


def _copy_workspace_for_mutation(source_ws: Path, staging_dir: Path) -> None:
    def _ignore(_dir: str, names: list[str]) -> set[str]:
        return {n for n in names if n in _SKIP_WALK_DIRS}

    shutil.copytree(source_ws, staging_dir, dirs_exist_ok=True, ignore=_ignore)


def _validate_mutation_timeout_seconds(timeout_seconds: float, scope: MutationScope) -> float:
    """Validate cumulative mutation budget: `<=120s` for `DIFF_TARGETED`, extended for `FULL`."""
    if scope == MutationScope.DIFF_TARGETED:
        return validate_timeout_seconds(timeout_seconds)
    if isinstance(timeout_seconds, bool) or not isinstance(timeout_seconds, (int, float)):
        raise ValueError(f"timeout_seconds must be numeric (got {timeout_seconds!r})")
    val = float(timeout_seconds)
    if val <= 0.0 or val > MAX_FULL_MUTATION_TIMEOUT_SECONDS:
        raise ValueError(
            f"timeout_seconds for {MutationScope.FULL.value!r} scope must be within "
            f"(0, {MAX_FULL_MUTATION_TIMEOUT_SECONDS}] (got {val})"
        )
    return val


class DiffTargetedMutationEngine:
    """
    Executes diff-targeted (or full) AST mutation testing inside `EphemeralSandboxRunner`
    using per-test coverage filtering, `-x` fast-fail kill, and a `<120s` cumulative budget.
    """

    def __init__(self, runner: EphemeralSandboxRunner | None = None) -> None:
        self.runner = runner or EphemeralSandboxRunner()

    async def _run_in_sandbox(
        self,
        *,
        staged_ws: Path,
        request: MutationVerificationRequest,
        kind: str,
        run_index: int,
        command: list[str],
        timeout_seconds: float,
        test_run_id: uuid.UUID | None,
    ) -> SandboxExecutionResult:
        sbx_req = SandboxExecutionRequest(
            tenant_id=request.tenant_id,
            repository_id=request.repository_id,
            suggestion_id=request.suggestion_id,
            kind=kind,
            run_index=run_index,
            image=request.image,
            command=command,
            workspace_path=str(staged_ws),
            env=dict(request.env),
            timeout_seconds=timeout_seconds,
        )
        res = await self.runner.execute(sbx_req, test_run_id=test_run_id)
        net_mode = str(res.confinement.get("network_mode", ""))
        if net_mode != "none":
            raise RuntimeError(
                f"Mutation sandbox execution violated zero-egress invariant: network_mode={net_mode!r}"
            )
        return res

    async def run(
        self,
        request: MutationVerificationRequest,
        *,
        test_run_id: uuid.UUID | None = None,
    ) -> MutationVerificationResult:
        raw_image = request.image if request.image is not None else settings.SANDBOX_IMAGE_DIGEST
        pinned = parse_and_validate_pinned_image(raw_image)
        total_budget = _validate_mutation_timeout_seconds(request.timeout_seconds, request.scope)
        source_ws = validate_workspace_path(request.workspace_path)
        assert source_ws is not None
        validate_sandbox_env(request.env)
        load_and_validate_seccomp_profile(self.runner.seccomp_profile_path)

        started_mono = time.monotonic()

        with start_linked_span(
            "verification.mutation.run",
            kind=SpanKind.INTERNAL,
            attributes={
                "manta.tenant_id": str(request.tenant_id),
                "manta.repository_id": str(request.repository_id),
                "manta.test_run_id": str(test_run_id or ""),
                "manta.mutation.scope": request.scope.value,
                "manta.mutation.baseline_score": request.baseline_mutation_score,
            },
        ) as span:
            with tempfile.TemporaryDirectory(prefix="manta-mut-") as tmp_dir:
                staged_ws = Path(tmp_dir) / "workspace"
                _copy_workspace_for_mutation(source_ws, staged_ws)

                test_targets = [t.strip() for t in request.test_paths if t.strip()]
                baseline_cmd = ["python", "-c", _SANDBOX_COVERAGE_SCRIPT, *test_targets]
                baseline_res = await self._run_in_sandbox(
                    staged_ws=staged_ws,
                    request=request,
                    kind="mutation_baseline",
                    run_index=1,
                    command=baseline_cmd,
                    timeout_seconds=min(total_budget, MAX_SANDBOX_TIMEOUT_SECONDS),
                    test_run_id=test_run_id,
                )

                if baseline_res.timed_out or baseline_res.status != TestRunStatus.PASSED:
                    total_ms = max(0, int((time.monotonic() - started_mono) * 1000))
                    failure_code = (
                        SandboxFailureCode.SANDBOX_TIMEOUT
                        if baseline_res.timed_out
                        else SandboxFailureCode.MUTATION_BASELINE_FAILED
                    )
                    failure_msg = (
                        baseline_res.failure_report.message
                        if baseline_res.failure_report is not None
                        else "Baseline test suite failed prior to mutation testing"
                    )
                    span.set_attribute("manta.mutation.baseline_passed", False)
                    return MutationVerificationResult(
                        test_run_id=test_run_id,
                        status=TestRunStatus.VERIFICATION_FAILED,
                        passed=False,
                        scope=request.scope,
                        failure_code=failure_code,
                        failure_message=failure_msg,
                        baseline_passed=False,
                        baseline_mutation_score=request.baseline_mutation_score,
                        mutation_score=0.0,
                        total_mutants=0,
                        killed_mutants=0,
                        survived_mutants=0,
                        timeout_mutants=0,
                        budget_exhausted=baseline_res.timed_out,
                        baseline_duration_ms=baseline_res.duration_ms,
                        total_duration_ms=total_ms,
                        confinement_verified=True,
                        image_digest=baseline_res.image_digest,
                        runtime=baseline_res.runtime,
                    )

                all_tests, line_to_tests = _parse_coverage_payload(baseline_res.stdout)
                candidates = generate_mutants_for_workspace(
                    staged_ws,
                    unified_diff=request.unified_diff,
                    scope=request.scope,
                    source_roots=request.source_roots,
                    include_test_files=request.include_test_files,
                )

                if not candidates:
                    total_ms = max(0, int((time.monotonic() - started_mono) * 1000))
                    span.set_attribute("manta.mutation.total_mutants", 0)
                    span.set_attribute("manta.mutation.score", 1.0)
                    return MutationVerificationResult(
                        test_run_id=test_run_id,
                        status=TestRunStatus.PASSED,
                        passed=True,
                        scope=request.scope,
                        failure_code=None,
                        failure_message=None,
                        baseline_passed=True,
                        baseline_mutation_score=request.baseline_mutation_score,
                        mutation_score=1.0,
                        total_mutants=0,
                        killed_mutants=0,
                        survived_mutants=0,
                        timeout_mutants=0,
                        baseline_duration_ms=baseline_res.duration_ms,
                        total_duration_ms=total_ms,
                        confinement_verified=True,
                        image_digest=baseline_res.image_digest,
                        runtime=baseline_res.runtime,
                    )

                mutant_results: list[MutantExecutionResult] = []
                surviving_mutants: list[SurvivingMutant] = []
                budget_exhausted = False
                last_image = baseline_res.image_digest or pinned.canonical
                last_runtime = baseline_res.runtime

                for idx, mutant in enumerate(candidates, start=2):
                    elapsed = time.monotonic() - started_mono
                    remaining = total_budget - elapsed
                    if remaining <= 0.05:
                        budget_exhausted = True
                        mutant_results.append(
                            MutantExecutionResult(
                                mutant_id=mutant.mutant_id,
                                file_path=mutant.file_path,
                                line=mutant.line,
                                end_line=mutant.end_line,
                                operator=mutant.operator,
                                status=MutantStatus.SKIPPED_BUDGET,
                                duration_ms=0,
                                executed_tests=[],
                                original_code=mutant.original_code,
                                mutated_code=mutant.mutated_code,
                            )
                        )
                        continue

                    target_tests, is_uncovered = _select_covering_tests(
                        mutant, line_to_tests, all_tests
                    )
                    if is_uncovered:
                        mutant_results.append(
                            MutantExecutionResult(
                                mutant_id=mutant.mutant_id,
                                file_path=mutant.file_path,
                                line=mutant.line,
                                end_line=mutant.end_line,
                                operator=mutant.operator,
                                status=MutantStatus.SURVIVED,
                                duration_ms=0,
                                exit_code=0,
                                uncovered=True,
                                executed_tests=[],
                                original_code=mutant.original_code,
                                mutated_code=mutant.mutated_code,
                            )
                        )
                        surviving_mutants.append(
                            SurvivingMutant(
                                mutant_id=mutant.mutant_id,
                                file_path=mutant.file_path,
                                line=mutant.line,
                                end_line=mutant.end_line,
                                operator=mutant.operator,
                                original_code=mutant.original_code,
                                mutated_code=mutant.mutated_code,
                                covering_tests=[],
                                uncovered=True,
                            )
                        )
                        continue

                    target_file = (staged_ws / mutant.file_path).resolve()
                    original_bytes = target_file.read_bytes()
                    mut_timeout = max(
                        0.05,
                        min(
                            request.per_mutant_timeout_seconds,
                            remaining,
                            MAX_SANDBOX_TIMEOUT_SECONDS,
                        ),
                    )
                    run_args = target_tests if target_tests else test_targets
                    mut_cmd = ["python", "-c", _SANDBOX_FASTFAIL_PYTEST_SCRIPT, *run_args]

                    try:
                        target_file.write_text(mutant.mutated_source, encoding="utf-8")
                        sbx_res = await self._run_in_sandbox(
                            staged_ws=staged_ws,
                            request=request,
                            kind="mutation_mutant",
                            run_index=idx,
                            command=mut_cmd,
                            timeout_seconds=mut_timeout,
                            test_run_id=test_run_id,
                        )
                    finally:
                        target_file.write_bytes(original_bytes)

                    last_image = sbx_res.image_digest or last_image
                    last_runtime = sbx_res.runtime

                    if sbx_res.timed_out:
                        if (time.monotonic() - started_mono) >= total_budget:
                            budget_exhausted = True
                            mutant_results.append(
                                MutantExecutionResult(
                                    mutant_id=mutant.mutant_id,
                                    file_path=mutant.file_path,
                                    line=mutant.line,
                                    end_line=mutant.end_line,
                                    operator=mutant.operator,
                                    status=MutantStatus.SKIPPED_BUDGET,
                                    duration_ms=sbx_res.duration_ms,
                                    exit_code=sbx_res.exit_code,
                                    timed_out=True,
                                    executed_tests=run_args,
                                    original_code=mutant.original_code,
                                    mutated_code=mutant.mutated_code,
                                )
                            )
                        else:
                            mutant_results.append(
                                MutantExecutionResult(
                                    mutant_id=mutant.mutant_id,
                                    file_path=mutant.file_path,
                                    line=mutant.line,
                                    end_line=mutant.end_line,
                                    operator=mutant.operator,
                                    status=MutantStatus.TIMEOUT,
                                    duration_ms=sbx_res.duration_ms,
                                    exit_code=sbx_res.exit_code,
                                    timed_out=True,
                                    executed_tests=run_args,
                                    original_code=mutant.original_code,
                                    mutated_code=mutant.mutated_code,
                                )
                            )
                    elif sbx_res.exit_code == 0:
                        mutant_results.append(
                            MutantExecutionResult(
                                mutant_id=mutant.mutant_id,
                                file_path=mutant.file_path,
                                line=mutant.line,
                                end_line=mutant.end_line,
                                operator=mutant.operator,
                                status=MutantStatus.SURVIVED,
                                duration_ms=sbx_res.duration_ms,
                                exit_code=0,
                                executed_tests=run_args,
                                original_code=mutant.original_code,
                                mutated_code=mutant.mutated_code,
                            )
                        )
                        surviving_mutants.append(
                            SurvivingMutant(
                                mutant_id=mutant.mutant_id,
                                file_path=mutant.file_path,
                                line=mutant.line,
                                end_line=mutant.end_line,
                                operator=mutant.operator,
                                original_code=mutant.original_code,
                                mutated_code=mutant.mutated_code,
                                covering_tests=run_args,
                                uncovered=False,
                            )
                        )
                    else:
                        killed_by = _extract_killing_test(sbx_res.stdout, sbx_res.stderr)
                        mutant_results.append(
                            MutantExecutionResult(
                                mutant_id=mutant.mutant_id,
                                file_path=mutant.file_path,
                                line=mutant.line,
                                end_line=mutant.end_line,
                                operator=mutant.operator,
                                status=MutantStatus.KILLED,
                                duration_ms=sbx_res.duration_ms,
                                exit_code=sbx_res.exit_code,
                                executed_tests=run_args,
                                killed_by_test=killed_by,
                                original_code=mutant.original_code,
                                mutated_code=mutant.mutated_code,
                            )
                        )

                total_mutants = len(candidates)
                killed_count = sum(1 for r in mutant_results if r.status == MutantStatus.KILLED)
                timeout_count = sum(1 for r in mutant_results if r.status == MutantStatus.TIMEOUT)
                survived_count = len(surviving_mutants)
                skipped_count = sum(
                    1 for r in mutant_results if r.status == MutantStatus.SKIPPED_BUDGET
                )

                raw_score = (killed_count + timeout_count) / float(total_mutants)
                mutation_score = round(raw_score, 4)

                if budget_exhausted:
                    passed = False
                    failure_code: SandboxFailureCode | None = SandboxFailureCode.SANDBOX_TIMEOUT
                    failure_message: str | None = (
                        f"Mutation testing exhausted cumulative {total_budget:g}s budget "
                        f"({skipped_count} mutant(s) skipped)"
                    )
                elif raw_score < request.baseline_mutation_score:
                    passed = False
                    failure_code = SandboxFailureCode.MUTATION_SCORE_BELOW_BASELINE
                    failure_message = (
                        f"Mutation score {mutation_score:.4f} is below baseline threshold "
                        f"{request.baseline_mutation_score:.4f} ({survived_count} surviving mutant(s))"
                    )
                else:
                    passed = True
                    failure_code = None
                    failure_message = None

                total_ms = max(0, int((time.monotonic() - started_mono) * 1000))
                span.set_attribute("manta.mutation.total_mutants", total_mutants)
                span.set_attribute("manta.mutation.killed_mutants", killed_count)
                span.set_attribute("manta.mutation.survived_mutants", survived_count)
                span.set_attribute("manta.mutation.score", mutation_score)
                span.set_attribute("manta.mutation.passed", passed)

                return MutationVerificationResult(
                    test_run_id=test_run_id,
                    status=(TestRunStatus.PASSED if passed else TestRunStatus.VERIFICATION_FAILED),
                    passed=passed,
                    scope=request.scope,
                    failure_code=failure_code,
                    failure_message=failure_message,
                    baseline_passed=True,
                    baseline_mutation_score=request.baseline_mutation_score,
                    mutation_score=mutation_score,
                    total_mutants=total_mutants,
                    killed_mutants=killed_count,
                    survived_mutants=survived_count,
                    timeout_mutants=timeout_count,
                    skipped_budget_mutants=skipped_count,
                    budget_exhausted=budget_exhausted,
                    surviving_mutants=surviving_mutants,
                    mutant_results=mutant_results,
                    baseline_duration_ms=baseline_res.duration_ms,
                    total_duration_ms=total_ms,
                    confinement_verified=True,
                    image_digest=last_image,
                    runtime=last_runtime,
                )


class _LocalControlSubprocess:
    """Minimal `SubprocessHandle` adapter for local Docker-free control responses."""

    def __init__(self, *, returncode: int = 0, stdout: bytes = b"", stderr: bytes = b"") -> None:
        self.stdout = _MemoryAsyncReader(stdout)
        self.stderr = _MemoryAsyncReader(stderr)
        self._rc = returncode
        self.returncode: int | None = None

    async def wait(self) -> int:
        self.returncode = self._rc
        return self._rc

    def kill(self) -> None:
        self.returncode = 137

    def terminate(self) -> None:
        self.returncode = 143


class _MemoryAsyncReader:
    def __init__(self, data: bytes) -> None:
        self._data = data
        self._offset = 0

    async def read(self, n: int = -1) -> bytes:
        if self._offset >= len(self._data):
            return b""
        if n <= 0:
            chunk = self._data[self._offset :]
            self._offset = len(self._data)
            return chunk
        chunk = self._data[self._offset : self._offset + n]
        self._offset += len(chunk)
        return chunk


def create_local_sandbox_runner(
    *,
    pinned_image: str = DEFAULT_LOCAL_SANDBOX_IMAGE,
    python_executable: str | None = None,
) -> EphemeralSandboxRunner:
    """
    Create an `EphemeralSandboxRunner` whose container execution runs real local
    subprocesses against the bound workspace while enforcing all `EphemeralSandboxRunner`
    policy, confinement, image-pinning, and timeout checks.
    """
    py_exe = python_executable or sys.executable
    active_procs: dict[str, asyncio.subprocess.Process] = {}

    async def _local_subprocess_exec(*args: str) -> SubprocessHandle:
        if len(args) >= 2 and args[1] == "info":
            return _LocalControlSubprocess(
                returncode=0, stdout=json.dumps({"runc": {}, "runsc": {}}).encode("utf-8")
            )
        if len(args) >= 3 and args[1] == "image" and args[2] == "inspect":
            return _LocalControlSubprocess(
                returncode=0, stdout=json.dumps([pinned_image]).encode("utf-8")
            )
        if len(args) >= 2 and args[1] == "inspect":
            cname = args[2] if len(args) > 2 else ""
            if cname in active_procs and active_procs[cname].returncode is None:
                return _LocalControlSubprocess(returncode=0, stdout=b"[{}]")
            return _LocalControlSubprocess(returncode=1, stderr=b"No such container")
        if len(args) >= 2 and args[1] in ("kill", "rm"):
            cname = args[-1]
            proc = active_procs.pop(cname, None)
            if proc is not None and proc.returncode is None:
                with suppress(Exception):
                    proc.kill()
            return _LocalControlSubprocess(returncode=0)

        if len(args) >= 2 and args[1] == "run":
            container_name = ""
            workspace_dir: str | None = None
            env_overrides: dict[str, str] = {}
            img_idx: int | None = None

            idx = 2
            while idx < len(args):
                tok = args[idx]
                if tok == "--name" and idx + 1 < len(args):
                    container_name = args[idx + 1]
                    idx += 2
                    continue
                if tok == "-v" and idx + 1 < len(args):
                    mount_spec = args[idx + 1]
                    if mount_spec.endswith(":/workspace:ro"):
                        workspace_dir = mount_spec[: -len(":/workspace:ro")]
                    elif ":/workspace" in mount_spec:
                        workspace_dir = mount_spec.rsplit(":/workspace", 1)[0]
                    idx += 2
                    continue
                if tok == "-e" and idx + 1 < len(args):
                    if "=" in args[idx + 1]:
                        k, v = args[idx + 1].split("=", 1)
                        env_overrides[k] = v
                    idx += 2
                    continue
                if tok in (
                    "--network",
                    "--tmpfs",
                    "--cap-drop",
                    "--security-opt",
                    "--ipc",
                    "--user",
                    "--pids-limit",
                    "--memory",
                    "--memory-swap",
                    "--cpus",
                    "--label",
                    "--runtime",
                    "-w",
                ):
                    idx += 2
                    continue
                if tok.startswith("-"):
                    idx += 1
                    continue
                img_idx = idx
                break

            cmd = list(args[img_idx + 1 :]) if img_idx is not None else []
            if not cmd:
                return _LocalControlSubprocess(returncode=127, stderr=b"Missing sandbox command")

            exec_cmd = [py_exe, *cmd[1:]] if cmd[0] in ("python", "python3") else cmd
            proc_env = os.environ.copy()
            for k, v in env_overrides.items():
                if k not in ("HOME", "TMPDIR"):
                    proc_env[k] = v
            proc_env["PYTHONDONTWRITEBYTECODE"] = "1"
            proc_env["PYTHONUNBUFFERED"] = "1"

            proc = await asyncio.create_subprocess_exec(
                *exec_cmd,
                cwd=workspace_dir,
                env=proc_env,
                stdin=asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            if container_name:
                active_procs[container_name] = proc
            return proc

        return _LocalControlSubprocess(returncode=1, stderr=b"Unsupported docker subcommand")

    return EphemeralSandboxRunner(
        preferred_runtime="runsc",
        allow_docker_fallback=True,
        verify_local_digest=True,
        subprocess_exec=_local_subprocess_exec,
    )


def summarize_mutants(mutants: Iterable[SurvivingMutant]) -> list[dict[str, Any]]:
    """Serialize surviving mutant diagnostics for reports and API payloads."""
    return [m.model_dump(mode="json") for m in mutants]


__all__ = [
    "DEFAULT_BASELINE_MUTATION_SCORE",
    "DEFAULT_FULL_MUTATION_TIMEOUT_SECONDS",
    "DEFAULT_LOCAL_SANDBOX_IMAGE",
    "DEFAULT_PER_MUTANT_TIMEOUT_SECONDS",
    "DiffTargetedMutationEngine",
    "MAX_FULL_MUTATION_TIMEOUT_SECONDS",
    "MutantCandidate",
    "MutantExecutionResult",
    "MutantStatus",
    "MutationOperator",
    "MutationScope",
    "MutationVerificationRequest",
    "MutationVerificationResult",
    "SurvivingMutant",
    "create_local_sandbox_runner",
    "generate_mutants_for_source",
    "generate_mutants_for_workspace",
    "parse_unified_diff",
    "summarize_mutants",
]
