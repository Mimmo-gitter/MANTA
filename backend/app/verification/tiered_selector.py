"""3-Tier Test Selection Engine & Sandbox Orchestrator (SCRUM-631 / TASK-410-1 / US-56)."""

from __future__ import annotations

import ast
from collections import deque
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass
from enum import StrEnum
from pathlib import Path
import re
import time
import uuid

from pydantic import BaseModel, Field

from app.refactoring.symbol_graph import InMemorySymbolGraph
from app.verification.mutation_engine import parse_unified_diff
from app.verification.runner import EphemeralSandboxRunner
from app.verification.schemas import (
    DEFAULT_SANDBOX_TIMEOUT_SECONDS,
    MAX_SANDBOX_TIMEOUT_SECONDS,
    SandboxExecutionRequest,
    SandboxExecutionResult,
    SandboxFailureCode,
    TestRunStatus,
)
from app.verification.static_gates import TierStatus

DEFAULT_FLAKY_RATE_THRESHOLD: float = 0.20
DEFAULT_MAX_FLAKY_RETRIES: int = 2
_SKIP_DIRS = frozenset(
    {".git", ".venv", "venv", "__pycache__", "node_modules", ".mypy_cache", ".ruff_cache"}
)
_PYTEST_LINE_RE = re.compile(
    r"^(?P<nodeid>[^\s:]+\.py::[^\s]+)\s+(?P<outcome>PASSED|FAILED|ERROR|SKIPPED|XFAIL|XPASS)\b"
)
_PYTEST_SUMMARY_RE = re.compile(
    r"(?:(?P<passed>\d+)\s+passed)|(?:(?P<failed>\d+)\s+failed)"
    r"|(?:(?P<errors>\d+)\s+errors?)|(?:(?P<skipped>\d+)\s+skipped)"
)


class TierName(StrEnum):
    """Canonical verification test tier identifiers."""

    TIER_1 = "tier_1"
    TIER_2 = "tier_2"
    TIER_3 = "tier_3"


@dataclass(frozen=True)
class _TestFileMeta:
    rel_path: str
    imported_modules: frozenset[str]
    imported_names: frozenset[str]
    referenced_names: frozenset[str]
    test_nodes_by_name: dict[str, str]
    test_node_refs: dict[str, frozenset[str]]
    is_integration: bool
    is_regression: bool


class TieredSelectionRequest(BaseModel):
    """Input describing changed code and context for 3-tier test selection."""

    tenant_id: uuid.UUID
    repository_id: uuid.UUID
    workspace_path: str = Field(..., min_length=1)
    suggestion_id: uuid.UUID | None = None
    unified_diff: str = ""
    changed_files: list[str] = Field(default_factory=list)
    changed_symbols: list[str] = Field(default_factory=list)
    coverage_map: dict[str, list[str]] = Field(default_factory=dict)
    image: str | None = None
    timeout_seconds: float = Field(
        default=DEFAULT_SANDBOX_TIMEOUT_SECONDS,
        gt=0.0,
        le=MAX_SANDBOX_TIMEOUT_SECONDS,
    )
    max_scip_depth: int = Field(default=2, ge=1, le=5)
    flaky_rate_threshold: float = Field(default=DEFAULT_FLAKY_RATE_THRESHOLD, ge=0.0, le=1.0)
    max_flaky_retries: int = Field(default=DEFAULT_MAX_FLAKY_RETRIES, ge=0, le=5)


class TieredTestPlan(BaseModel):
    """Deterministic selected targets across Tiers 1, 2, and 3."""

    changed_files: list[str] = Field(default_factory=list)
    changed_symbols: list[str] = Field(default_factory=list)
    scip_related_symbols: list[str] = Field(default_factory=list)
    scip_related_files: list[str] = Field(default_factory=list)
    tier_1_targets: list[str] = Field(default_factory=list)
    tier_2_targets: list[str] = Field(default_factory=list)
    tier_3_targets: list[str] = Field(default_factory=list)

    def targets_for_tier(self, tier: TierName) -> list[str]:
        if tier == TierName.TIER_1:
            return list(self.tier_1_targets)
        if tier == TierName.TIER_2:
            return list(self.tier_2_targets)
        return list(self.tier_3_targets)


class ParsedTestOutcome(BaseModel):
    """Single parsed pytest node outcome."""

    node_id: str
    outcome: str


class TierExecutionSummary(BaseModel):
    """Execution metrics recorded for a single verification tier."""

    tier: TierName
    status: TierStatus
    selected_targets: list[str] = Field(default_factory=list)
    executed: int = Field(default=0, ge=0)
    passed: int = Field(default=0, ge=0)
    failed: int = Field(default=0, ge=0)
    skipped: int = Field(default=0, ge=0)
    retried_flaky: int = Field(default=0, ge=0)
    flaky_quarantined: list[str] = Field(default_factory=list)
    duration_ms: int = Field(default=0, ge=0)
    exit_code: int | None = None
    failure_message: str | None = None
    outcomes: list[ParsedTestOutcome] = Field(default_factory=list)


class TieredExecutionReport(BaseModel):
    """Aggregated outcome from executing Tiers 1 -> 2 -> 3 sequentially."""

    status: TestRunStatus
    passed: bool
    failed_stage: str | None = None
    failure_code: SandboxFailureCode | None = None
    total_duration_ms: int = Field(default=0, ge=0)
    plan: TieredTestPlan
    tiers: list[TierExecutionSummary] = Field(default_factory=list)


def _normalize_rel_path(path_value: str) -> str:
    return path_value.replace("\\", "/").lstrip("./")


def _module_candidates_for_path(rel_path: str) -> set[str]:
    norm = _normalize_rel_path(rel_path)
    if norm.endswith(".py"):
        norm = norm[:-3]
    parts = [p for p in norm.split("/") if p and p != "__init__"]
    candidates: set[str] = set()
    for start in range(len(parts)):
        dotted = ".".join(parts[start:])
        if dotted:
            candidates.add(dotted)
    if parts:
        candidates.add(parts[-1])
    return candidates


def _collect_ast_names(node: ast.AST) -> frozenset[str]:
    names: set[str] = set()
    for sub in ast.walk(node):
        if isinstance(sub, ast.Name):
            names.add(sub.id)
        elif isinstance(sub, ast.Attribute):
            names.add(sub.attr)
    return frozenset(names)


def _extract_enclosing_symbols_at_lines(source: str, line_numbers: set[int]) -> set[str]:
    """Resolve top-level and class-qualified Python symbol names enclosing modified lines."""
    try:
        tree = ast.parse(source)
    except SyntaxError:
        return set()

    found: set[str] = set()
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            end_ln = getattr(node, "end_lineno", node.lineno) or node.lineno
            if not line_numbers or any(node.lineno <= ln <= end_ln for ln in line_numbers):
                found.add(node.name)
        elif isinstance(node, ast.ClassDef):
            cls_end = getattr(node, "end_lineno", node.lineno) or node.lineno
            cls_hit = not line_numbers or any(node.lineno <= ln <= cls_end for ln in line_numbers)
            if cls_hit:
                found.add(node.name)
            for child in node.body:
                if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    c_end = getattr(child, "end_lineno", child.lineno) or child.lineno
                    if not line_numbers or any(child.lineno <= ln <= c_end for ln in line_numbers):
                        found.add(child.name)
                        found.add(f"{node.name}.{child.name}")
    return found


def extract_changed_files_and_symbols(
    workspace_path: Path,
    *,
    unified_diff: str = "",
    changed_files: list[str] | None = None,
    changed_symbols: list[str] | None = None,
) -> tuple[list[str], list[str]]:
    """Extract normalized changed Python file paths and affected symbols from diff/hints."""
    lines_by_file: dict[str, set[int]] = parse_unified_diff(unified_diff) if unified_diff else {}
    file_set: set[str] = set(lines_by_file.keys())
    for item in changed_files or []:
        norm = _normalize_rel_path(item)
        if norm:
            file_set.add(norm)

    symbol_set: set[str] = {s.strip() for s in (changed_symbols or []) if s and s.strip()}
    for rel_path in sorted(file_set):
        if not rel_path.endswith(".py"):
            continue
        full_path = workspace_path / rel_path
        if not full_path.is_file():
            continue
        src = full_path.read_text(encoding="utf-8", errors="ignore")
        symbol_set.update(
            _extract_enclosing_symbols_at_lines(src, lines_by_file.get(rel_path, set()))
        )

    return sorted(file_set), sorted(symbol_set)


def _inspect_test_file(workspace_path: Path, path: Path) -> _TestFileMeta:
    rel_path = _normalize_rel_path(str(path.relative_to(workspace_path)))
    src = path.read_text(encoding="utf-8", errors="ignore")
    imported_modules: set[str] = set()
    imported_names: set[str] = set()
    referenced_names: set[str] = set()
    test_nodes_by_name: dict[str, str] = {}
    test_node_refs: dict[str, frozenset[str]] = {}

    try:
        tree = ast.parse(src)
    except SyntaxError:
        tree = ast.Module(body=[], type_ignores=[])

    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                imported_modules.add(alias.name)
                imported_names.add(alias.asname or alias.name.split(".")[-1])
        elif isinstance(node, ast.ImportFrom):
            if node.module:
                imported_modules.add(node.module)
            for alias in node.names:
                imported_names.add(alias.name)
        elif isinstance(node, ast.Name):
            referenced_names.add(node.id)
        elif isinstance(node, ast.Attribute):
            referenced_names.add(node.attr)

    for item in getattr(tree, "body", []):
        if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)) and item.name.startswith(
            "test_"
        ):
            node_id = f"{rel_path}::{item.name}"
            test_nodes_by_name[item.name] = node_id
            test_node_refs[node_id] = _collect_ast_names(item)
        elif isinstance(item, ast.ClassDef) and item.name.startswith("Test"):
            for child in item.body:
                if isinstance(
                    child, (ast.FunctionDef, ast.AsyncFunctionDef)
                ) and child.name.startswith("test_"):
                    node_id = f"{rel_path}::{item.name}::{child.name}"
                    test_nodes_by_name[child.name] = node_id
                    test_node_refs[node_id] = _collect_ast_names(child)

    lower_rel = rel_path.lower()
    is_regression = "regression" in lower_rel
    is_integration = ("integration" in lower_rel or "/e2e/" in lower_rel) and not is_regression
    return _TestFileMeta(
        rel_path=rel_path,
        imported_modules=frozenset(imported_modules),
        imported_names=frozenset(imported_names),
        referenced_names=frozenset(referenced_names),
        test_nodes_by_name=test_nodes_by_name,
        test_node_refs=test_node_refs,
        is_integration=is_integration,
        is_regression=is_regression,
    )


def _discover_test_files(workspace_path: Path) -> list[_TestFileMeta]:
    metas: list[_TestFileMeta] = []
    for py_file in sorted(workspace_path.rglob("*.py")):
        rel_parts = py_file.relative_to(workspace_path).parts
        if any(part in _SKIP_DIRS for part in rel_parts):
            continue
        name = py_file.name
        if name.startswith("test_") or name.endswith("_test.py"):
            metas.append(_inspect_test_file(workspace_path, py_file))
    return metas


def _build_ast_neighbor_context(
    workspace_path: Path,
    changed_files: list[str],
    changed_symbols: list[str],
    max_depth: int,
) -> tuple[set[str], set[str]]:
    """Lightweight AST import/reference graph fallback when SCIP index is not loaded."""
    module_to_file: dict[str, str] = {}
    file_to_imports: dict[str, set[str]] = {}
    file_to_defs: dict[str, set[str]] = {}
    file_to_refs: dict[str, set[str]] = {}

    for py_file in sorted(workspace_path.rglob("*.py")):
        rel_parts = py_file.relative_to(workspace_path).parts
        if any(part in _SKIP_DIRS for part in rel_parts):
            continue
        name = py_file.name
        if name.startswith("test_") or name.endswith("_test.py") or name == "conftest.py":
            continue
        rel = _normalize_rel_path(str(py_file.relative_to(workspace_path)))
        for cand in _module_candidates_for_path(rel):
            module_to_file.setdefault(cand, rel)

        src = py_file.read_text(encoding="utf-8", errors="ignore")
        try:
            tree = ast.parse(src)
        except SyntaxError:
            continue
        imps: set[str] = set()
        defs: set[str] = set()
        refs: set[str] = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    imps.add(alias.name)
            elif isinstance(node, ast.ImportFrom) and node.module:
                imps.add(node.module)
                for alias in node.names:
                    refs.add(alias.name)
            elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                defs.add(node.name)
            elif isinstance(node, ast.Call):
                if isinstance(node.func, ast.Name):
                    refs.add(node.func.id)
                elif isinstance(node.func, ast.Attribute):
                    refs.add(node.func.attr)
        file_to_imports[rel] = imps
        file_to_defs[rel] = defs
        file_to_refs[rel] = refs

    # Build undirected adjacency among production source files by imports + shared symbol refs
    adj: dict[str, set[str]] = {f: set() for f in file_to_imports}
    changed_short = {s.split(".")[-1] for s in changed_symbols}
    for f_src, imps in file_to_imports.items():
        for imp in imps:
            for mod_name, target_file in module_to_file.items():
                if target_file != f_src and (imp == mod_name or imp.endswith(f".{mod_name}")):
                    adj[f_src].add(target_file)
                    adj[target_file].add(f_src)
        if file_to_refs[f_src] & changed_short:
            for cf in changed_files:
                if cf in adj and cf != f_src:
                    adj[f_src].add(cf)
                    adj[cf].add(f_src)

    related_files: set[str] = set()
    related_symbols: set[str] = set()
    visited = set(changed_files)
    queue: deque[tuple[str, int]] = deque((cf, 0) for cf in changed_files)
    while queue:
        curr, depth = queue.popleft()
        if depth >= max_depth:
            continue
        for nxt in sorted(adj.get(curr, ())):
            if nxt not in visited:
                visited.add(nxt)
                related_files.add(nxt)
                related_symbols.update(file_to_defs.get(nxt, ()))
                queue.append((nxt, depth + 1))

    return related_files, related_symbols


class TieredTestSelector:
    """Resolve Tier 1 (unit), Tier 2 (SCIP integration), and Tier 3 (regression) targets."""

    def __init__(self, symbol_graph: InMemorySymbolGraph | None = None) -> None:
        self._symbol_graph = symbol_graph

    def select(self, request: TieredSelectionRequest) -> TieredTestPlan:
        workspace = Path(request.workspace_path).resolve()
        changed_files, changed_symbols = extract_changed_files_and_symbols(
            workspace,
            unified_diff=request.unified_diff,
            changed_files=request.changed_files,
            changed_symbols=request.changed_symbols,
        )
        test_metas = _discover_test_files(workspace)
        changed_short_syms = {s.split(".")[-1] for s in changed_symbols}
        changed_modules: set[str] = set()
        for cf in changed_files:
            changed_modules.update(_module_candidates_for_path(cf))

        # --- Tier 1: Affected Unit Tests (coverage_map + AST direct references) ---
        tier1_seen: set[str] = set()
        tier1_targets: list[str] = []
        tier1_files: set[str] = set()

        for cov_key in list(changed_files) + list(changed_symbols):
            for mapped in request.coverage_map.get(_normalize_rel_path(cov_key), []):
                norm_t = _normalize_rel_path(mapped)
                if norm_t not in tier1_seen:
                    tier1_seen.add(norm_t)
                    tier1_targets.append(norm_t)
                    tier1_files.add(norm_t.split("::", 1)[0])

        for meta in test_metas:
            if meta.is_integration or meta.is_regression:
                continue
            imports_changed_mod = any(
                any(imp == cm or imp.endswith(f".{cm}") for cm in changed_modules)
                for imp in meta.imported_modules
            )
            matched_nodes = [
                nid
                for nid, refs in sorted(meta.test_node_refs.items())
                if refs & changed_short_syms
            ]
            if matched_nodes:
                for nid in matched_nodes:
                    if nid not in tier1_seen:
                        tier1_seen.add(nid)
                        tier1_targets.append(nid)
                tier1_files.add(meta.rel_path)
            elif imports_changed_mod and meta.rel_path not in tier1_seen:
                tier1_seen.add(meta.rel_path)
                tier1_targets.append(meta.rel_path)
                tier1_files.add(meta.rel_path)

        # Fallback: if no specific Tier 1 unit targets matched and non-test files changed, run unit files
        if not tier1_targets:
            for meta in test_metas:
                if not meta.is_integration and not meta.is_regression:
                    tier1_targets.append(meta.rel_path)
                    tier1_files.add(meta.rel_path)

        # --- Tier 2: SCIP Caller/Callee Integration Tests ---
        scip_related_files: set[str] = set()
        scip_related_symbols: set[str] = set()
        if self._symbol_graph is not None and self._symbol_graph.symbol_count > 0:
            probe_candidates = list(dict.fromkeys(changed_symbols + sorted(changed_short_syms)))
            for sym in probe_candidates:
                for node in self._symbol_graph.get_callers(
                    sym, max_depth=request.max_scip_depth, limit=100
                ) + self._symbol_graph.get_callees(
                    sym, max_depth=request.max_scip_depth, limit=100
                ):
                    if node.display_name:
                        scip_related_symbols.add(node.display_name.split(".")[-1])
                    if node.symbol:
                        scip_related_symbols.add(node.symbol.split(".")[-1])
                    if node.file_path:
                        scip_related_files.add(_normalize_rel_path(node.file_path))

        ast_files, ast_syms = _build_ast_neighbor_context(
            workspace, changed_files, changed_symbols, request.max_scip_depth
        )
        scip_related_files.update(ast_files)
        scip_related_symbols.update(ast_syms)

        scip_modules: set[str] = set(changed_modules)
        for rf in scip_related_files:
            scip_modules.update(_module_candidates_for_path(rf))
        tier2_symbol_pool = scip_related_symbols | changed_short_syms

        tier2_targets: list[str] = []
        tier2_files: set[str] = set()
        for meta in test_metas:
            if meta.is_regression or meta.rel_path in tier1_files:
                continue
            touches_scip_mod = any(
                any(imp == sm or imp.endswith(f".{sm}") for sm in scip_modules)
                for imp in meta.imported_modules
            )
            touches_scip_sym = bool(meta.referenced_names & tier2_symbol_pool)
            if meta.is_integration or touches_scip_mod or touches_scip_sym:
                tier2_targets.append(meta.rel_path)
                tier2_files.add(meta.rel_path)

        # --- Tier 3: Module Regression Suite (remaining uncovered tests) ---
        tier3_targets: list[str] = []
        for meta in test_metas:
            if meta.rel_path in tier1_files or meta.rel_path in tier2_files:
                continue
            tier3_targets.append(meta.rel_path)

        return TieredTestPlan(
            changed_files=changed_files,
            changed_symbols=changed_symbols,
            scip_related_symbols=sorted(scip_related_symbols),
            scip_related_files=sorted(scip_related_files),
            tier_1_targets=tier1_targets,
            tier_2_targets=tier2_targets,
            tier_3_targets=tier3_targets,
        )


def parse_pytest_output(
    stdout: str, stderr: str = ""
) -> tuple[list[ParsedTestOutcome], dict[str, int]]:
    """Parse pytest `-v` node results and summary totals from container output."""
    combined = f"{stdout}\n{stderr}"
    outcomes: list[ParsedTestOutcome] = []
    seen_nodes: set[str] = set()
    for line in combined.splitlines():
        m = _PYTEST_LINE_RE.match(line.strip())
        if m:
            nid = m.group("nodeid")
            if nid not in seen_nodes:
                seen_nodes.add(nid)
                outcomes.append(ParsedTestOutcome(node_id=nid, outcome=m.group("outcome")))

    counts = {"passed": 0, "failed": 0, "errors": 0, "skipped": 0}
    for out in outcomes:
        if out.outcome in ("PASSED", "XPASS", "XFAIL"):
            counts["passed"] += 1
        elif out.outcome == "FAILED":
            counts["failed"] += 1
        elif out.outcome == "ERROR":
            counts["errors"] += 1
        elif out.outcome == "SKIPPED":
            counts["skipped"] += 1

    if not outcomes:
        for line in reversed(combined.splitlines()):
            if " in " in line and ("passed" in line or "failed" in line or "error" in line):
                for m in _PYTEST_SUMMARY_RE.finditer(line):
                    for key in ("passed", "failed", "errors", "skipped"):
                        if m.group(key):
                            counts[key] = max(counts[key], int(m.group(key)))
                break

    counts["executed"] = counts["passed"] + counts["failed"] + counts["errors"]
    return outcomes, counts


def _lookup_flake_rate(node_id: str, flaky_rates: Mapping[str, float]) -> float:
    if node_id in flaky_rates:
        return float(flaky_rates[node_id])
    bare_name = node_id.rsplit("::", 1)[-1]
    if bare_name in flaky_rates:
        return float(flaky_rates[bare_name])
    return 0.0


SandboxExecutor = Callable[[SandboxExecutionRequest], Awaitable[SandboxExecutionResult]]


class TieredTestOrchestrator:
    """Execute Tiers 1 -> 2 -> 3 sequentially inside `EphemeralSandboxRunner`."""

    def __init__(
        self,
        *,
        runner: EphemeralSandboxRunner | None = None,
        selector: TieredTestSelector | None = None,
        symbol_graph: InMemorySymbolGraph | None = None,
    ) -> None:
        self._runner = runner or EphemeralSandboxRunner()
        self._selector = selector or TieredTestSelector(symbol_graph=symbol_graph)

    async def execute(
        self,
        request: TieredSelectionRequest,
        *,
        flaky_rates: Mapping[str, float] | None = None,
        test_run_id: uuid.UUID | None = None,
        sandbox_executor: SandboxExecutor | None = None,
    ) -> TieredExecutionReport:
        t_start = time.monotonic()
        plan = self._selector.select(request)
        rates = flaky_rates or {}
        executor = sandbox_executor or self._runner.execute
        summaries: list[TierExecutionSummary] = []

        short_circuited = False
        failed_stage: str | None = None
        failure_code: SandboxFailureCode | None = None

        for idx, tier in enumerate((TierName.TIER_1, TierName.TIER_2, TierName.TIER_3), start=1):
            targets = plan.targets_for_tier(tier)
            if short_circuited:
                summaries.append(
                    TierExecutionSummary(
                        tier=tier,
                        status=TierStatus.SKIPPED,
                        selected_targets=targets,
                    )
                )
                continue

            if not targets:
                summaries.append(
                    TierExecutionSummary(
                        tier=tier,
                        status=TierStatus.PASSED,
                        selected_targets=[],
                    )
                )
                continue

            sandbox_req = SandboxExecutionRequest(
                tenant_id=request.tenant_id,
                repository_id=request.repository_id,
                suggestion_id=request.suggestion_id,
                kind=tier.value,
                run_index=idx,
                image=request.image,
                command=["python", "-m", "pytest", "-v", "--tb=short", *targets],
                workspace_path=request.workspace_path,
                timeout_seconds=request.timeout_seconds,
            )
            exec_res = await executor(sandbox_req)
            outcomes, counts = parse_pytest_output(exec_res.stdout, exec_res.stderr)
            failed_nodes = [o.node_id for o in outcomes if o.outcome in ("FAILED", "ERROR")]
            total_duration = exec_res.duration_ms
            retried_flaky = 0
            quarantined: list[str] = []

            if (exec_res.status != TestRunStatus.PASSED or failed_nodes) and failed_nodes:
                flaky_nodes = [
                    nid
                    for nid in failed_nodes
                    if _lookup_flake_rate(nid, rates) >= request.flaky_rate_threshold
                ]
                non_flaky_nodes = [nid for nid in failed_nodes if nid not in flaky_nodes]

                if not non_flaky_nodes and flaky_nodes and request.max_flaky_retries > 0:
                    remaining_flaky = list(flaky_nodes)
                    for retry_attempt in range(1, request.max_flaky_retries + 1):
                        if not remaining_flaky:
                            break
                        retried_flaky += 1
                        retry_req = SandboxExecutionRequest(
                            tenant_id=request.tenant_id,
                            repository_id=request.repository_id,
                            suggestion_id=request.suggestion_id,
                            kind=f"{tier.value}_retry",
                            run_index=idx * 10 + retry_attempt,
                            image=request.image,
                            command=[
                                "python",
                                "-m",
                                "pytest",
                                "-v",
                                "--tb=short",
                                *remaining_flaky,
                            ],
                            workspace_path=request.workspace_path,
                            timeout_seconds=request.timeout_seconds,
                        )
                        retry_res = await executor(retry_req)
                        total_duration += retry_res.duration_ms
                        retry_outcomes, _ = parse_pytest_output(retry_res.stdout, retry_res.stderr)
                        still_failing = [
                            o.node_id for o in retry_outcomes if o.outcome in ("FAILED", "ERROR")
                        ]
                        if retry_res.status == TestRunStatus.PASSED and not still_failing:
                            remaining_flaky = []
                            break
                        if still_failing:
                            remaining_flaky = still_failing

                    quarantined = list(flaky_nodes)
                    # Quarantine known high-flake tests so they do not trigger false rejections
                    outcomes = [
                        (
                            ParsedTestOutcome(node_id=o.node_id, outcome="FLAKY_QUARANTINED")
                            if o.node_id in quarantined
                            else o
                        )
                        for o in outcomes
                    ]
                    summaries.append(
                        TierExecutionSummary(
                            tier=tier,
                            status=TierStatus.PASSED,
                            selected_targets=targets,
                            executed=max(counts["executed"], len(outcomes)),
                            passed=counts["passed"],
                            failed=0,
                            skipped=counts["skipped"],
                            retried_flaky=retried_flaky,
                            flaky_quarantined=quarantined,
                            duration_ms=total_duration,
                            exit_code=0,
                            outcomes=outcomes,
                        )
                    )
                    continue

            tier_failed = (
                exec_res.status != TestRunStatus.PASSED or (counts["failed"] + counts["errors"]) > 0
            )
            if tier_failed:
                short_circuited = True
                failed_stage = tier.value
                failure_code = exec_res.failure_code or SandboxFailureCode.TEST_EXECUTION_FAILED
                fail_msg = (
                    exec_res.failure_report.message
                    if exec_res.failure_report is not None
                    else (exec_res.stderr or exec_res.stdout or "Tiered test execution failed")
                )
                summaries.append(
                    TierExecutionSummary(
                        tier=tier,
                        status=TierStatus.FAILED,
                        selected_targets=targets,
                        executed=max(counts["executed"], 1 if failed_nodes else 0),
                        passed=counts["passed"],
                        failed=max(counts["failed"] + counts["errors"], 1),
                        skipped=counts["skipped"],
                        retried_flaky=retried_flaky,
                        flaky_quarantined=quarantined,
                        duration_ms=total_duration,
                        exit_code=exec_res.exit_code,
                        failure_message=fail_msg[:4096],
                        outcomes=outcomes,
                    )
                )
            else:
                summaries.append(
                    TierExecutionSummary(
                        tier=tier,
                        status=TierStatus.PASSED,
                        selected_targets=targets,
                        executed=counts["executed"],
                        passed=counts["passed"],
                        failed=0,
                        skipped=counts["skipped"],
                        retried_flaky=retried_flaky,
                        flaky_quarantined=quarantined,
                        duration_ms=total_duration,
                        exit_code=exec_res.exit_code if exec_res.exit_code is not None else 0,
                        outcomes=outcomes,
                    )
                )

        total_ms = max(0, int((time.monotonic() - t_start) * 1000))
        overall_passed = not short_circuited
        return TieredExecutionReport(
            status=(TestRunStatus.PASSED if overall_passed else TestRunStatus.VERIFICATION_FAILED),
            passed=overall_passed,
            failed_stage=failed_stage,
            failure_code=failure_code,
            total_duration_ms=total_ms,
            plan=plan,
            tiers=summaries,
        )


__all__ = [
    "DEFAULT_FLAKY_RATE_THRESHOLD",
    "DEFAULT_MAX_FLAKY_RETRIES",
    "ParsedTestOutcome",
    "TierExecutionSummary",
    "TierName",
    "TieredExecutionReport",
    "TieredSelectionRequest",
    "TieredTestOrchestrator",
    "TieredTestPlan",
    "TieredTestSelector",
    "extract_changed_files_and_symbols",
    "parse_pytest_output",
]
