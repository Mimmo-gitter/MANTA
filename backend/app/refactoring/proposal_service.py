"""SCRUM-617 (TASK-407-1 / US-54): Tree-sitter + SCIP context builder & LLM RefactoringSuggestion synthesizer."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass, field
from datetime import datetime, timezone
import json
import logging
from pathlib import Path
import re
from typing import Any
import uuid

import httpx
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator
from sqlalchemy import desc, select
from sqlalchemy.ext.asyncio import AsyncSession
import tree_sitter
import tree_sitter_python

from app.ai.client_factory import (
    AI_MODE_CLOUD_ZDR,
    AI_MODE_LOCAL_ONLY,
    AIClientFactory,
    BaseAIClient,
    ChatCompletionResult,
    generate_deterministic_local_refactoring_json,
)
from app.config import settings
from app.db.models.models import CodeAnalysis, RefactoringSuggestion, Tenant
from app.refactoring.scip_indexer import _SKIP_DIRS
from app.refactoring.symbol_graph import InMemorySymbolGraph, SymbolNode

logger = logging.getLogger("app.refactoring.proposal_service")

_PY_LANGUAGE = tree_sitter.Language(tree_sitter_python.language())

_BRANCH_NODE_TYPES = frozenset(
    {
        "if_statement",
        "elif_clause",
        "for_statement",
        "while_statement",
        "except_clause",
        "with_statement",
        "conditional_expression",
        "case_clause",
        "boolean_operator",
        "for_in_clause",
    }
)
_NESTING_NODE_TYPES = frozenset(
    {
        "if_statement",
        "for_statement",
        "while_statement",
        "with_statement",
        "try_statement",
        "match_statement",
    }
)

_UNIFIED_DIFF_HUNK_RE = re.compile(r"^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@", re.MULTILINE)


class RefactoringProposalError(RuntimeError):
    """Base error raised during refactoring context building or LLM synthesis."""


class ContextOverflowError(RefactoringProposalError):
    """Raised when an analyzed file/symbol exceeds complexity or token-budget limits."""

    code = "CONTEXT_WINDOW_OVERFLOW"

    def __init__(
        self,
        message: str,
        *,
        file_path: str | None = None,
        estimated_tokens: int = 0,
        token_budget: int = 0,
        reason: str = "context_overflow",
    ) -> None:
        super().__init__(message)
        self.file_path = file_path
        self.estimated_tokens = estimated_tokens
        self.token_budget = token_budget
        self.reason = reason


class ProposalSchemaError(RefactoringProposalError):
    """Raised when an LLM output fails strict RefactoringSuggestion schema validation."""


@dataclass(frozen=True, slots=True)
class TreeSitterSymbolAST:
    """Extracted Tree-sitter Python AST/CST symbol metadata and complexity metrics."""

    file_path: str
    symbol_name: str
    qualified_name: str
    kind: str
    start_line: int
    end_line: int
    parameters: tuple[str, ...]
    parameter_types: dict[str, str]
    return_type: str | None
    cyclomatic_complexity: int
    max_nesting_depth: int
    loc: int
    source_code: str
    has_syntax_error: bool = False


@dataclass(frozen=True, slots=True)
class ScipCallerContext:
    """SCIP call-graph neighbor enriched with Tree-sitter signature/type context."""

    symbol: str
    display_name: str
    file_path: str
    line: int
    kind: str
    signature_types: str = ""


@dataclass(frozen=True, slots=True)
class RefactoringContextUnit:
    """Bounded AST + SCIP context unit eligible for single-window or chunked LLM synthesis."""

    file_path: str
    symbol_id: str
    display_name: str
    kind: str
    start_line: int
    end_line: int
    source_code: str
    parameters: tuple[str, ...]
    parameter_types: dict[str, str]
    return_type: str | None
    cyclomatic_complexity: int
    max_nesting_depth: int
    callers: tuple[ScipCallerContext, ...] = field(default_factory=tuple)
    callees: tuple[ScipCallerContext, ...] = field(default_factory=tuple)
    estimated_tokens: int = 1


class SynthesizedRefactoringProposal(BaseModel):
    """Strict structured JSON schema emitted by the refactoring proposal synthesizer."""

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    target_file: str = Field(..., min_length=1, max_length=512)
    target_symbol: str = Field(..., min_length=1, max_length=512)
    rationale: str = Field(..., min_length=5, max_length=4000)
    proposed_diff: str = Field(..., min_length=10)
    generated_unit_tests: str = Field(..., min_length=10)

    @field_validator("proposed_diff")
    @classmethod
    def validate_unified_diff(cls, value: str) -> str:
        has_headers = "--- " in value and "+++ " in value
        has_hunk = bool(_UNIFIED_DIFF_HUNK_RE.search(value))
        if not (has_headers and has_hunk):
            raise ValueError(
                "proposed_diff must be a valid minimal unified diff with ---/+++ headers and @@ hunk"
            )
        return value

    @field_validator("generated_unit_tests")
    @classmethod
    def validate_python_unit_tests_syntax(cls, value: str) -> str:
        parser = tree_sitter.Parser(_PY_LANGUAGE)
        tree = parser.parse(value.encode("utf-8"))
        if tree.root_node.has_error:
            raise ValueError("generated_unit_tests contains invalid Python syntax")
        if "def test_" not in value:
            raise ValueError("generated_unit_tests must define at least one pytest test_ function")
        return value


def estimate_tokens(text: str) -> int:
    """Deterministic ~4-chars-per-token estimator used for context-window budgeting."""
    if not text:
        return 1
    return max(1, (len(text) + 3) // 4)


def _node_text(source_bytes: bytes, node: tree_sitter.Node | None) -> str:
    if node is None:
        return ""
    return source_bytes[node.start_byte : node.end_byte].decode("utf-8", errors="replace")


def _extract_parameters_and_types(
    source_bytes: bytes,
    params_node: tree_sitter.Node | None,
) -> tuple[tuple[str, ...], dict[str, str]]:
    if params_node is None:
        return (), {}

    names: list[str] = []
    param_types: dict[str, str] = {}

    for child in params_node.children:
        ctype = child.type
        if ctype == "identifier":
            name = _node_text(source_bytes, child).strip()
            if name:
                names.append(name)
        elif ctype == "typed_parameter":
            type_node = child.child_by_field_name("type")
            name_node = next(
                (
                    sub
                    for sub in child.children
                    if sub.type in ("identifier", "list_splat_pattern", "dictionary_splat_pattern")
                ),
                None,
            )
            name = _node_text(source_bytes, name_node).strip()
            if name:
                names.append(name)
                if type_node is not None:
                    param_types[name] = _node_text(source_bytes, type_node).strip()
        elif ctype == "default_parameter":
            name_node = child.child_by_field_name("name")
            name = _node_text(source_bytes, name_node).strip()
            if name:
                names.append(name)
        elif ctype == "typed_default_parameter":
            name_node = child.child_by_field_name("name")
            type_node = child.child_by_field_name("type")
            name = _node_text(source_bytes, name_node).strip()
            if name:
                names.append(name)
                if type_node is not None:
                    param_types[name] = _node_text(source_bytes, type_node).strip()
        elif ctype in ("list_splat_pattern", "dictionary_splat_pattern"):
            name = _node_text(source_bytes, child).strip()
            if name:
                names.append(name)

    return tuple(names), param_types


def _compute_cst_complexity_and_nesting(node: tree_sitter.Node) -> tuple[int, int]:
    """Compute McCabe cyclomatic complexity and max control-flow nesting depth."""
    complexity = 1
    max_depth = 0

    def _walk(curr: tree_sitter.Node, depth: int) -> None:
        nonlocal complexity, max_depth
        if curr.type in _BRANCH_NODE_TYPES:
            complexity += 1
        next_depth = depth + 1 if curr.type in _NESTING_NODE_TYPES else depth
        if next_depth > max_depth:
            max_depth = next_depth
        for child in curr.children:
            _walk(child, next_depth)

    body = node.child_by_field_name("body") or node
    _walk(body, 0)
    return complexity, max_depth


def parse_python_source_with_treesitter(source: str, file_path: str) -> list[TreeSitterSymbolAST]:
    """Parse Python source using Tree-sitter CST and extract classes/functions + metrics."""
    source_bytes = source.encode("utf-8", errors="replace")
    parser = tree_sitter.Parser(_PY_LANGUAGE)
    tree = parser.parse(source_bytes)
    root = tree.root_node

    extracted: list[TreeSitterSymbolAST] = []

    def _visit(node: tree_sitter.Node, class_stack: list[str]) -> None:
        if node.type == "decorated_definition":
            inner = node.child_by_field_name("definition")
            if inner is not None:
                _visit_def(inner, outer_node=node, class_stack=class_stack)
            return
        if node.type in ("class_definition", "function_definition"):
            _visit_def(node, outer_node=node, class_stack=class_stack)
            return
        for child in node.children:
            _visit(child, class_stack)

    def _visit_def(
        node: tree_sitter.Node,
        *,
        outer_node: tree_sitter.Node,
        class_stack: list[str],
    ) -> None:
        name_node = node.child_by_field_name("name")
        sym_name = _node_text(source_bytes, name_node).strip()
        if not sym_name:
            return

        start_line = int(outer_node.start_point[0]) + 1
        end_line = int(outer_node.end_point[0]) + 1
        loc = max(1, end_line - start_line + 1)
        snippet = _node_text(source_bytes, outer_node)
        complexity, nesting = _compute_cst_complexity_and_nesting(node)

        if node.type == "class_definition":
            qual = ".".join([*class_stack, sym_name]) if class_stack else sym_name
            extracted.append(
                TreeSitterSymbolAST(
                    file_path=file_path,
                    symbol_name=sym_name,
                    qualified_name=qual,
                    kind="class",
                    start_line=start_line,
                    end_line=end_line,
                    parameters=(),
                    parameter_types={},
                    return_type=None,
                    cyclomatic_complexity=complexity,
                    max_nesting_depth=nesting,
                    loc=loc,
                    source_code=snippet,
                    has_syntax_error=bool(outer_node.has_error),
                )
            )
            body = node.child_by_field_name("body")
            if body is not None:
                for child in body.children:
                    _visit(child, [*class_stack, sym_name])
            return

        # function_definition (covers both `def` and `async def`)
        params_node = node.child_by_field_name("parameters")
        params, param_types = _extract_parameters_and_types(source_bytes, params_node)
        ret_node = node.child_by_field_name("return_type")
        ret_type = _node_text(source_bytes, ret_node).strip() or None
        kind = "method" if class_stack else "function"
        qual = ".".join([*class_stack, sym_name]) if class_stack else sym_name

        extracted.append(
            TreeSitterSymbolAST(
                file_path=file_path,
                symbol_name=sym_name,
                qualified_name=qual,
                kind=kind,
                start_line=start_line,
                end_line=end_line,
                parameters=params,
                parameter_types=param_types,
                return_type=ret_type,
                cyclomatic_complexity=complexity,
                max_nesting_depth=nesting,
                loc=loc,
                source_code=snippet,
                has_syntax_error=bool(outer_node.has_error),
            )
        )

    _visit(root, [])
    return extracted


def extract_repo_treesitter_symbols(
    repo_path: Path | str,
    *,
    max_files: int = 200,
) -> list[TreeSitterSymbolAST]:
    """Walk a local Python repository checkout and parse AST symbols via Tree-sitter."""
    root = Path(repo_path).resolve()
    if not root.is_dir():
        return []

    symbols: list[TreeSitterSymbolAST] = []
    file_count = 0
    for py_file in sorted(root.rglob("*.py")):
        rel = py_file.relative_to(root)
        if any(part in _SKIP_DIRS for part in rel.parts):
            continue
        if not py_file.is_file():
            continue
        file_count += 1
        if file_count > max_files:
            break
        try:
            source = py_file.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        symbols.extend(parse_python_source_with_treesitter(source, rel.as_posix()))
    return symbols


def get_graph_coupling_stats(graph: InMemorySymbolGraph | None) -> tuple[int, int]:
    """Return `(max_fan_in, max_fan_out)` across all nodes in an InMemorySymbolGraph."""
    if graph is None:
        return 0, 0
    callers_adj = getattr(graph, "_callers", ())
    callees_adj = getattr(graph, "_callees", ())
    max_in = max((len(adj) for adj in callers_adj), default=0)
    max_out = max((len(adj) for adj in callees_adj), default=0)
    return max_in, max_out


def compute_tech_debt_score(
    *,
    ast_symbols: Sequence[TreeSitterSymbolAST] = (),
    symbols_count: int = 0,
    edges_count: int = 0,
    max_fan_in: int = 0,
    max_fan_out: int = 0,
) -> float:
    """
    Compute deterministic SRS §3.4.37 technical debt score in [0.00, 100.00].

    Blends SCIP call-graph coupling density/fan-in/fan-out with Tree-sitter CST metrics
    (cyclomatic complexity, nesting depth, function length, parameter bloat, untyped APIs).
    """
    if symbols_count <= 0 and edges_count <= 0 and not ast_symbols:
        return 0.0

    coupling_score = 0.0
    if symbols_count > 0 and edges_count > 0:
        coupling_score += min(35.0, (edges_count / symbols_count) * 15.0)
    hub_excess = max(0, max_fan_in - 2) + max(0, max_fan_out - 3)
    coupling_score += min(20.0, hub_excess * 2.5)

    ast_score = 0.0
    callables = [s for s in ast_symbols if s.kind in ("function", "method")]
    if callables:
        n = len(callables)
        avg_cc = sum(s.cyclomatic_complexity for s in callables) / n
        max_cc = max(s.cyclomatic_complexity for s in callables)
        avg_loc = sum(s.loc for s in callables) / n
        max_nest = max(s.max_nesting_depth for s in callables)

        untyped_count = 0
        total_non_self_params = 0
        excessive_param_fns = 0
        for sym in callables:
            non_self = [p for p in sym.parameters if p not in ("self", "cls")]
            total_non_self_params += len(non_self)
            untyped_count += sum(1 for p in non_self if p not in sym.parameter_types)
            if len(non_self) > 4:
                excessive_param_fns += 1

        ast_score += min(20.0, max(0.0, avg_cc - 2.0) * 3.0 + max(0, max_cc - 5) * 1.5)
        ast_score += min(10.0, max(0.0, avg_loc - 15.0) * 0.25)
        ast_score += min(8.0, max(0, max_nest - 2) * 2.0)
        ast_score += min(4.0, (excessive_param_fns / n) * 8.0)
        if total_non_self_params > 0:
            ast_score += min(3.0, (untyped_count / total_non_self_params) * 3.0)
    elif ast_symbols:
        max_cc = max(s.cyclomatic_complexity for s in ast_symbols)
        ast_score += min(15.0, max(0, max_cc - 2) * 2.0)

    total = min(100.0, max(0.0, coupling_score + ast_score))
    return round(total, 2)


def _format_signature(ast_sym: TreeSitterSymbolAST | None) -> str:
    if ast_sym is None or ast_sym.kind == "class":
        return ""
    parts: list[str] = []
    for pname in ast_sym.parameters:
        ptype = ast_sym.parameter_types.get(pname)
        parts.append(f"{pname}: {ptype}" if ptype else pname)
    ret = f" -> {ast_sym.return_type}" if ast_sym.return_type else ""
    return f"({', '.join(parts)}){ret}"


def _build_ast_lookup(
    ast_symbols: Sequence[TreeSitterSymbolAST],
) -> tuple[dict[tuple[str, str], TreeSitterSymbolAST], dict[str, list[TreeSitterSymbolAST]]]:
    by_file_qual: dict[tuple[str, str], TreeSitterSymbolAST] = {}
    by_short: dict[str, list[TreeSitterSymbolAST]] = {}
    for sym in ast_symbols:
        by_file_qual[(sym.file_path, sym.qualified_name)] = sym
        by_file_qual.setdefault((sym.file_path, sym.symbol_name), sym)
        by_short.setdefault(sym.symbol_name, []).append(sym)
    return by_file_qual, by_short


def _match_ast_for_node(
    node: SymbolNode,
    by_file_qual: dict[tuple[str, str], TreeSitterSymbolAST],
    by_short: dict[str, list[TreeSitterSymbolAST]],
) -> TreeSitterSymbolAST | None:
    direct = by_file_qual.get((node.file_path, node.display_name))
    if direct is not None:
        return direct
    for cand in by_short.get(node.display_name, ()):
        if cand.file_path == node.file_path:
            return cand
    cands = by_short.get(node.display_name, ())
    return cands[0] if cands else None


def _build_unit_text_for_budget(
    file_path: str,
    symbol_id: str,
    source_code: str,
    callers: Sequence[ScipCallerContext],
    callees: Sequence[ScipCallerContext],
) -> str:
    caller_str = "\n".join(
        f"- {c.display_name} ({c.file_path}:{c.line}) {c.signature_types}".strip() for c in callers
    )
    callee_str = "\n".join(
        f"- {c.display_name} ({c.file_path}:{c.line}) {c.signature_types}".strip() for c in callees
    )
    return f"{file_path}\n{symbol_id}\n{caller_str}\n{callee_str}\n{source_code}"


def build_scip_treesitter_context(
    *,
    graph: InMemorySymbolGraph | None,
    repo_path: Path | str | None,
    target_symbol: str | None = None,
    repo_full_name: str = "",
) -> tuple[list[RefactoringContextUnit], list[TreeSitterSymbolAST], int, int]:
    """
    Combine SCIP callers/callees/types with Tree-sitter AST nodes into prioritized context units.

    Returns `(context_units, all_ast_symbols, max_fan_in, max_fan_out)`.
    """
    ast_symbols = extract_repo_treesitter_symbols(repo_path) if repo_path is not None else []
    by_file_qual, by_short = _build_ast_lookup(ast_symbols)
    max_fan_in, max_fan_out = get_graph_coupling_stats(graph)

    def _to_caller_ctx(node: SymbolNode) -> ScipCallerContext:
        matched = _match_ast_for_node(node, by_file_qual, by_short)
        return ScipCallerContext(
            symbol=node.symbol,
            display_name=node.display_name,
            file_path=node.file_path,
            line=node.line,
            kind=node.kind,
            signature_types=_format_signature(matched),
        )

    def _make_unit(
        *,
        file_path: str,
        symbol_id: str,
        display_name: str,
        kind: str,
        ast_sym: TreeSitterSymbolAST | None,
        scip_lookup_key: str,
    ) -> RefactoringContextUnit:
        callers: tuple[ScipCallerContext, ...] = ()
        callees: tuple[ScipCallerContext, ...] = ()
        if graph is not None:
            callers = tuple(
                _to_caller_ctx(n) for n in graph.get_callers(scip_lookup_key, max_depth=1, limit=25)
            )
            callees = tuple(
                _to_caller_ctx(n) for n in graph.get_callees(scip_lookup_key, max_depth=1, limit=25)
            )

        src = ast_sym.source_code if ast_sym is not None else ""
        est_tokens = estimate_tokens(
            _build_unit_text_for_budget(file_path, symbol_id, src, callers, callees)
        )
        return RefactoringContextUnit(
            file_path=file_path,
            symbol_id=symbol_id,
            display_name=display_name,
            kind=kind,
            start_line=ast_sym.start_line if ast_sym is not None else 1,
            end_line=ast_sym.end_line if ast_sym is not None else 1,
            source_code=src,
            parameters=ast_sym.parameters if ast_sym is not None else (),
            parameter_types=ast_sym.parameter_types if ast_sym is not None else {},
            return_type=ast_sym.return_type if ast_sym is not None else None,
            cyclomatic_complexity=ast_sym.cyclomatic_complexity if ast_sym is not None else 1,
            max_nesting_depth=ast_sym.max_nesting_depth if ast_sym is not None else 0,
            callers=callers,
            callees=callees,
            estimated_tokens=est_tokens,
        )

    units: list[RefactoringContextUnit] = []

    if target_symbol:
        target_node = graph.get_node(target_symbol) if graph is not None else None
        if target_node is not None:
            matched_ast = _match_ast_for_node(target_node, by_file_qual, by_short)
            units.append(
                _make_unit(
                    file_path=target_node.file_path or f"{repo_full_name or 'repo'}/module.py",
                    symbol_id=target_node.symbol,
                    display_name=target_node.display_name,
                    kind=target_node.kind,
                    ast_sym=matched_ast,
                    scip_lookup_key=target_node.symbol,
                )
            )
            if matched_ast is not None:
                for sibling in ast_symbols:
                    if (
                        sibling.file_path == matched_ast.file_path
                        and sibling.qualified_name != matched_ast.qualified_name
                        and sibling.kind in ("function", "method")
                    ):
                        units.append(
                            _make_unit(
                                file_path=sibling.file_path,
                                symbol_id=sibling.qualified_name,
                                display_name=sibling.symbol_name,
                                kind=sibling.kind,
                                ast_sym=sibling,
                                scip_lookup_key=sibling.symbol_name,
                            )
                        )
            return units, ast_symbols, max_fan_in, max_fan_out

        # Target symbol wasn't in graph (or graph is None); fall back to Tree-sitter AST match
        matched_list = [
            s
            for s in ast_symbols
            if target_symbol in (s.qualified_name, s.symbol_name) or s.file_path == target_symbol
        ]
        for sym in matched_list:
            units.append(
                _make_unit(
                    file_path=sym.file_path,
                    symbol_id=sym.qualified_name,
                    display_name=sym.symbol_name,
                    kind=sym.kind,
                    ast_sym=sym,
                    scip_lookup_key=sym.symbol_name,
                )
            )
        if units:
            return units, ast_symbols, max_fan_in, max_fan_out

    # Auto-rank AST symbols by complexity + SCIP coupling
    callable_ast = [s for s in ast_symbols if s.kind in ("function", "method")]
    if not callable_ast:
        callable_ast = list(ast_symbols)

    if callable_ast:
        scored: list[tuple[tuple[int, int, int], TreeSitterSymbolAST, SymbolNode | None]] = []
        for sym in callable_ast:
            scip_node = graph.get_node(sym.symbol_name) if graph is not None else None
            c_in = len(graph.get_callers(scip_node.symbol)) if graph and scip_node else 0
            c_out = len(graph.get_callees(scip_node.symbol)) if graph and scip_node else 0
            rank = (sym.cyclomatic_complexity * 2 + c_in + c_out, sym.loc, -sym.start_line)
            scored.append((rank, sym, scip_node))
        scored.sort(key=lambda item: item[0], reverse=True)

        primary_file = scored[0][1].file_path
        for _, sym, scip_node in scored:
            if sym.file_path != primary_file and len(units) >= 6:
                continue
            units.append(
                _make_unit(
                    file_path=sym.file_path,
                    symbol_id=scip_node.symbol if scip_node is not None else sym.qualified_name,
                    display_name=sym.symbol_name,
                    kind=sym.kind,
                    ast_sym=sym,
                    scip_lookup_key=scip_node.symbol if scip_node is not None else sym.symbol_name,
                )
            )
        return units, ast_symbols, max_fan_in, max_fan_out

    # Metadata-only fallback when source checkout is absent (e.g. s3:// metadata-only SCIP test)
    if graph is not None and graph.symbol_count > 0:
        nodes_raw, _ = graph.get_graph_slice(root_symbol=target_symbol, depth=1, limit=5)
        for n in nodes_raw:
            sym_id = str(n["id"])
            units.append(
                _make_unit(
                    file_path=str(n.get("file_path") or f"{repo_full_name or 'repo'}/module.py"),
                    symbol_id=sym_id,
                    display_name=str(n.get("display_name") or sym_id),
                    kind=str(n.get("kind") or "function"),
                    ast_sym=None,
                    scip_lookup_key=sym_id,
                )
            )
    else:
        safe_repo = repo_full_name or "repository"
        fallback_sym = target_symbol or "module"
        units.append(
            RefactoringContextUnit(
                file_path=f"{safe_repo}/__scip_metadata__.py",
                symbol_id=fallback_sym,
                display_name=fallback_sym,
                kind="function",
                start_line=1,
                end_line=1,
                source_code="",
                parameters=(),
                parameter_types={},
                return_type=None,
                cyclomatic_complexity=1,
                max_nesting_depth=0,
                callers=(),
                callees=(),
                estimated_tokens=32,
            )
        )

    return units, ast_symbols, max_fan_in, max_fan_out


def pack_context_chunks(
    units: Sequence[RefactoringContextUnit],
    *,
    max_context_tokens: int,
    max_chunks: int,
    max_file_complexity: int,
    target_symbol: str | None = None,
) -> tuple[list[list[RefactoringContextUnit]], list[str]]:
    """
    Pack AST/SCIP context units along symbol boundaries into context-window chunks,
    rejecting overly complex files or oversized atomic AST symbols fail-closed.
    """
    if not units:
        return [], []

    prompt_reserve = min(512, max(64, max_context_tokens // 4))
    window_budget = max(64, max_context_tokens - prompt_reserve)

    units_by_file: dict[str, list[RefactoringContextUnit]] = {}
    for unit in units:
        units_by_file.setdefault(unit.file_path, []).append(unit)

    rejected_files: list[str] = []
    valid_units: list[RefactoringContextUnit] = []
    rejection_reasons: list[tuple[str, int, int, str]] = []

    for file_path, file_units in units_by_file.items():
        total_complexity = sum(u.cyclomatic_complexity for u in file_units)
        if total_complexity > max_file_complexity:
            rejected_files.append(file_path)
            rejection_reasons.append(
                (
                    file_path,
                    sum(u.estimated_tokens for u in file_units),
                    window_budget,
                    f"file cyclomatic complexity {total_complexity} exceeds limit {max_file_complexity}",
                )
            )
            continue

        oversized = next((u for u in file_units if u.estimated_tokens > window_budget), None)
        if oversized is not None:
            rejected_files.append(file_path)
            rejection_reasons.append(
                (
                    file_path,
                    oversized.estimated_tokens,
                    window_budget,
                    (
                        f"atomic symbol '{oversized.display_name}' ({oversized.estimated_tokens} tokens) "
                        f"exceeds single-chunk budget ({window_budget} tokens)"
                    ),
                )
            )
            continue

        valid_units.extend(file_units)

    if not valid_units:
        file_path, est, budget, reason = rejection_reasons[0]
        raise ContextOverflowError(
            f"Context overflow for '{file_path}': {reason}",
            file_path=file_path,
            estimated_tokens=est,
            token_budget=budget,
            reason=reason,
        )

    chunks: list[list[RefactoringContextUnit]] = []
    current_chunk: list[RefactoringContextUnit] = []
    current_tokens = 0

    for unit in valid_units:
        if current_chunk and (current_tokens + unit.estimated_tokens > window_budget):
            chunks.append(current_chunk)
            current_chunk = [unit]
            current_tokens = unit.estimated_tokens
        else:
            current_chunk.append(unit)
            current_tokens += unit.estimated_tokens

    if current_chunk:
        chunks.append(current_chunk)

    if len(chunks) > max_chunks:
        total_est = sum(u.estimated_tokens for u in valid_units)
        primary_file = valid_units[0].file_path
        if target_symbol or len(units_by_file) == 1:
            raise ContextOverflowError(
                (
                    f"Context overflow for '{primary_file}': requires {len(chunks)} chunks "
                    f"(max_chunks={max_chunks}, estimated_tokens={total_est})"
                ),
                file_path=primary_file,
                estimated_tokens=total_est,
                token_budget=window_budget * max_chunks,
                reason="max_chunks_exceeded",
            )
        chunks = chunks[:max_chunks]

    return chunks, rejected_files


def _build_refactoring_response_format() -> dict[str, Any]:
    return {
        "type": "json_schema",
        "json_schema": {
            "name": "refactoring_suggestion",
            "strict": True,
            "schema": SynthesizedRefactoringProposal.model_json_schema(),
        },
    }


def _build_refactoring_messages(
    chunk: Sequence[RefactoringContextUnit],
    *,
    chunk_index: int,
    total_chunks: int,
    repo_full_name: str,
    tech_debt_score: float,
) -> list[dict[str, str]]:
    primary = chunk[0]
    schema_json = json.dumps(
        SynthesizedRefactoringProposal.model_json_schema(), separators=(",", ":")
    )
    system_prompt = (
        "You are a Principal Software Engineer generating a minimal, safe Python refactoring "
        "proposal grounded strictly in the provided SCIP call graph and Tree-sitter AST context. "
        "Preserve all public function signatures and caller contracts. "
        "Return ONLY a valid JSON object matching this schema (no Markdown fences): "
        f"{schema_json}"
    )

    sections = [
        f"Repository: {repo_full_name}",
        f"Chunk: {chunk_index + 1}/{total_chunks}",
        f"Tech Debt Score (SRS 3.4.37): {tech_debt_score}",
        f"Target File: {primary.file_path}",
        f"Target Symbol: {primary.symbol_id}",
        f"Line Range: {primary.start_line}-{primary.end_line}",
        f"SCIP Callers Count: {len(primary.callers)}",
    ]

    for unit in chunk:
        sig_desc = ", ".join(
            f"{p}: {unit.parameter_types[p]}" if p in unit.parameter_types else p
            for p in unit.parameters
        )
        ret_desc = f" -> {unit.return_type}" if unit.return_type else ""
        sections.append(
            f"\n--- AST Symbol: {unit.display_name} ({unit.kind}) "
            f"lines {unit.start_line}-{unit.end_line} "
            f"CC={unit.cyclomatic_complexity} nesting={unit.max_nesting_depth} "
            f"sig=({sig_desc}){ret_desc} ---"
        )
        if unit.callers:
            sections.append("SCIP Callers:")
            for c in unit.callers:
                sections.append(f"  - {c.symbol} [{c.file_path}:{c.line}] {c.signature_types}")
        if unit.callees:
            sections.append("SCIP Callees:")
            for c in unit.callees:
                sections.append(f"  - {c.symbol} [{c.file_path}:{c.line}] {c.signature_types}")
        if unit.source_code:
            sections.append(f"Source Code:\n```python\n{unit.source_code}\n```")

    return [
        {"role": "system", "content": system_prompt},
        {"role": "user", "content": "\n".join(sections)},
    ]


def _merge_chunk_proposals(
    proposals: Sequence[SynthesizedRefactoringProposal],
) -> SynthesizedRefactoringProposal:
    if len(proposals) == 1:
        return proposals[0]

    primary = proposals[0]
    merged_rationale = " | ".join(p.rationale for p in proposals)[:4000]
    merged_diff = "\n\n".join(p.proposed_diff.strip() for p in proposals) + "\n"

    seen_tests: list[str] = []
    for idx, prop in enumerate(proposals):
        block = prop.generated_unit_tests.strip()
        if idx > 0:
            # Avoid duplicate top-level imports / colliding test function names across chunks
            lines = [
                ln
                for ln in block.splitlines()
                if not (ln.startswith("import ") or ln.startswith("from "))
            ]
            block = "\n".join(lines).strip()
            block = re.sub(
                r"(?m)^def (test_[a-zA-Z0-9_]+)\(",
                rf"def \1_chunk{idx + 1}(",
                block,
            )
        if block:
            seen_tests.append(block)

    merged_tests = "\n\n".join(seen_tests) + "\n"
    return SynthesizedRefactoringProposal(
        target_file=primary.target_file,
        target_symbol=primary.target_symbol,
        rationale=merged_rationale,
        proposed_diff=merged_diff,
        generated_unit_tests=merged_tests,
    )


async def _load_tenant_ai_mode(db: AsyncSession, tenant_id: uuid.UUID) -> str:
    tenant = (await db.scalars(select(Tenant).where(Tenant.id == tenant_id))).first()
    if tenant is None or not getattr(tenant, "ai_processing_mode", None):
        return AI_MODE_LOCAL_ONLY
    return str(tenant.ai_processing_mode)


async def upsert_code_analysis(
    db: AsyncSession,
    *,
    tenant_id: uuid.UUID,
    project_id: uuid.UUID,
    repository_id: uuid.UUID,
    commit_sha: str,
    tech_debt_score: float,
) -> CodeAnalysis:
    """Create or update the `CodeAnalysis` row for `(repository_id, commit_sha)` under RLS."""
    existing = (
        await db.scalars(
            select(CodeAnalysis)
            .where(
                CodeAnalysis.tenant_id == tenant_id,
                CodeAnalysis.project_id == project_id,
                CodeAnalysis.repository_id == repository_id,
                CodeAnalysis.commit_sha == commit_sha,
            )
            .order_by(desc(CodeAnalysis.created_at))
            .limit(1)
        )
    ).first()
    if existing is not None:
        existing.tech_debt_score = tech_debt_score
        await db.flush()
        return existing

    row = CodeAnalysis(
        id=uuid.uuid4(),
        tenant_id=tenant_id,
        project_id=project_id,
        repository_id=repository_id,
        commit_sha=commit_sha,
        tech_debt_score=tech_debt_score,
        created_at=datetime.now(timezone.utc),
    )
    db.add(row)
    await db.flush()
    return row


async def generate_and_persist_refactoring_proposal(
    db: AsyncSession,
    *,
    tenant_id: uuid.UUID,
    project_id: uuid.UUID,
    repository_id: uuid.UUID,
    repo_full_name: str,
    commit_sha: str,
    graph: InMemorySymbolGraph | None,
    repo_path: Path | str | None = None,
    target_symbol: str | None = None,
    pull_request_id: uuid.UUID | None = None,
    requested_ai_mode: str | None = None,
    max_context_tokens: int | None = None,
    ai_client: BaseAIClient | None = None,
    fallback_symbols_count: int = 0,
) -> tuple[CodeAnalysis, RefactoringSuggestion, float, str, int, list[str]]:
    """
    Build Tree-sitter + SCIP context, compute `CodeAnalysis.tech_debt_score`,
    enforce tenant AI policy via `AIClientFactory`, chunk/synthesize minimal diff + tests,
    and persist `RefactoringSuggestion(status='UNVERIFIED')`.
    """
    units, ast_symbols, max_fan_in, max_fan_out = build_scip_treesitter_context(
        graph=graph,
        repo_path=repo_path,
        target_symbol=target_symbol,
        repo_full_name=repo_full_name,
    )

    symbols_count = graph.symbol_count if graph is not None else fallback_symbols_count
    edges_count = graph.edge_count if graph is not None else 0
    tech_debt_score = compute_tech_debt_score(
        ast_symbols=ast_symbols,
        symbols_count=symbols_count,
        edges_count=edges_count,
        max_fan_in=max_fan_in,
        max_fan_out=max_fan_out,
    )

    tenant_mode = await _load_tenant_ai_mode(db, tenant_id)
    effective_mode, client, owns_client = AIClientFactory.for_tenant(
        tenant_mode,
        requested_mode=requested_ai_mode,
        ai_client=ai_client,
    )

    resolved_budget = max_context_tokens or (
        settings.REFACTORING_CLOUD_MAX_CONTEXT_TOKENS
        if effective_mode == AI_MODE_CLOUD_ZDR
        else settings.REFACTORING_LOCAL_MAX_CONTEXT_TOKENS
    )

    try:
        chunks, rejected_files = pack_context_chunks(
            units,
            max_context_tokens=resolved_budget,
            max_chunks=settings.REFACTORING_MAX_CHUNKS,
            max_file_complexity=settings.REFACTORING_MAX_FILE_COMPLEXITY,
            target_symbol=target_symbol,
        )

        response_format = _build_refactoring_response_format()
        chunk_proposals: list[SynthesizedRefactoringProposal] = []
        for idx, chunk in enumerate(chunks):
            messages = _build_refactoring_messages(
                chunk,
                chunk_index=idx,
                total_chunks=len(chunks),
                repo_full_name=repo_full_name,
                tech_debt_score=tech_debt_score,
            )
            try:
                completion = await client.chat_complete_with_usage(
                    messages,
                    response_format=response_format,
                    temperature=0.0,
                )
            except (httpx.TimeoutException, httpx.ConnectError, httpx.HTTPStatusError) as exc:
                is_transient_status = not isinstance(
                    exc, httpx.HTTPStatusError
                ) or exc.response.status_code in {429, 500, 502, 503, 504}
                if (
                    effective_mode == AI_MODE_CLOUD_ZDR
                    and settings.CLOUD_ZDR_FALLBACK_TO_LOCAL_ON_OUTAGE
                    and is_transient_status
                ):
                    logger.warning(
                        "Cloud ZDR LLM unavailable for refactoring synthesis (%s%s); "
                        "serving deterministic SCIP-grounded local fallback with zero data egress.",
                        type(exc).__name__,
                        f" HTTP {exc.response.status_code}"
                        if isinstance(exc, httpx.HTTPStatusError)
                        else "",
                    )
                    fallback_content = generate_deterministic_local_refactoring_json(messages)
                    completion = ChatCompletionResult(
                        content=fallback_content,
                        model="deterministic-local-outage-fallback",
                    )
                else:
                    raise
            try:
                validated = SynthesizedRefactoringProposal.model_validate_json(
                    completion.content.strip()
                )
            except (ValidationError, ValueError) as exc:
                raise ProposalSchemaError(
                    f"LLM output failed RefactoringSuggestion schema validation: {exc}"
                ) from exc
            chunk_proposals.append(validated)

        merged = _merge_chunk_proposals(chunk_proposals)
    finally:
        if owns_client:
            await client.aclose()

    analysis_row = await upsert_code_analysis(
        db,
        tenant_id=tenant_id,
        project_id=project_id,
        repository_id=repository_id,
        commit_sha=commit_sha,
        tech_debt_score=tech_debt_score,
    )

    suggestion_row = RefactoringSuggestion(
        id=uuid.uuid4(),
        tenant_id=tenant_id,
        analysis_id=analysis_row.id,
        project_id=project_id,
        repository_id=repository_id,
        pull_request_id=pull_request_id,
        status="UNVERIFIED",
        proposed_diff=merged.proposed_diff,
        generated_unit_tests=merged.generated_unit_tests,
        created_at=datetime.now(timezone.utc),
    )
    db.add(suggestion_row)
    await db.flush()

    return (
        analysis_row,
        suggestion_row,
        tech_debt_score,
        effective_mode,
        len(chunks),
        rejected_files,
    )


__all__ = [
    "ContextOverflowError",
    "ProposalSchemaError",
    "RefactoringContextUnit",
    "RefactoringProposalError",
    "ScipCallerContext",
    "SynthesizedRefactoringProposal",
    "TreeSitterSymbolAST",
    "build_scip_treesitter_context",
    "compute_tech_debt_score",
    "estimate_tokens",
    "extract_repo_treesitter_symbols",
    "generate_and_persist_refactoring_proposal",
    "get_graph_coupling_stats",
    "pack_context_chunks",
    "parse_python_source_with_treesitter",
    "upsert_code_analysis",
]
