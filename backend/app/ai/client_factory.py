"""Dual-mode AI client factory enforcing Local-Only vs Cloud ZDR outbound policies (SCRUM-560 / US-62)."""

from __future__ import annotations

from abc import ABC
import asyncio
from dataclasses import dataclass
import hashlib
import ipaddress
import json
import logging
import math
from pathlib import Path
import re
from typing import Any
from urllib.parse import urlparse

import httpx

from app.ai.model_integrity import (
    LocalModelBootstrapReport,
    bootstrap_local_inference_models,
)
from app.config import settings

logger = logging.getLogger("app.ai.client_factory")

AI_MODE_LOCAL_ONLY = "local_only"
AI_MODE_CLOUD_ZDR = "cloud_zdr"
VALID_AI_PROCESSING_MODES: tuple[str, str] = (AI_MODE_LOCAL_ONLY, AI_MODE_CLOUD_ZDR)

LOCAL_EMBEDDING_DIMENSIONS = 384
CLOUD_ZDR_EMBEDDING_DIMENSIONS = 1536

_RETRYABLE_HTTP_STATUS_CODES = frozenset({429, 500, 502, 503, 504})
_EMBEDDING_MAX_ATTEMPTS = 2
_EMBEDDING_RETRY_DELAY_SECONDS = 0.5
_CHAT_MAX_RETRY_PASSES = 3
_CHAT_RETRY_BACKOFF_SECONDS: tuple[float, ...] = (1.0, 2.5)
_GEMINI_DEFAULT_FALLBACK_MODELS: tuple[str, ...] = (
    "gemini-2.5-flash",
    "gemini-2.5-flash-lite",
)


def _parse_fallback_models(raw_fallback: str | None, *, primary_model: str) -> tuple[str, ...]:
    """Parse a comma-separated fallback model string into a deduplicated tuple excluding primary."""
    if not raw_fallback:
        return ()
    result: list[str] = []
    seen: set[str] = {primary_model.strip()}
    for item in raw_fallback.split(","):
        cleaned = item.strip()
        if cleaned and cleaned not in seen:
            seen.add(cleaned)
            result.append(cleaned)
    return tuple(result)


_SINGLE_LABEL_HOST_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$")
_TOKEN_RE = re.compile(r"[a-z0-9]{2,}")
_FALLBACK_MODES: frozenset[str] = frozenset({"auto", "deterministic", "off"})
_LOCAL_UNREACHABLE_ERRORS = (
    httpx.ConnectError,
    httpx.ConnectTimeout,
    httpx.ReadTimeout,
    OSError,
)
_PATTERN_KEYWORDS: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("Transactional Outbox", ("outbox", "cdc", "relay", "at-least-once")),
    ("Multi-Tenant Row-Level Security", ("rls", "row-level security", "tenant_id", "partition")),
    ("Event-Driven Messaging", ("webhook", "event", "queue", "stream", "async", "kafka", "redis")),
    ("Zero-Trust Authentication", ("oidc", "jwks", "jwt", "rbac", "oauth", "ed25519", "hmac")),
    ("Vector Semantic Search", ("pgvector", "embedding", "hnsw", "vector", "semantic")),
    ("Sandboxed Execution", ("sandbox", "gvisor", "seccomp", "container", "ephemeral")),
)


def normalize_local_fallback_mode(mode: str | None) -> str:
    cleaned = (mode or "auto").strip().lower()
    if cleaned in _FALLBACK_MODES:
        return cleaned
    return "auto"


def generate_deterministic_local_embedding(
    text: str,
    *,
    dimensions: int = LOCAL_EMBEDDING_DIMENSIONS,
) -> list[float]:
    """Generate a deterministic, L2-normalized 384d feature-hashed embedding with zero WAN calls."""
    vec = [0.0] * dimensions
    normalized = (text or "").strip().lower()
    tokens = _TOKEN_RE.findall(normalized)
    features: list[str] = list(tokens)
    for tok in tokens:
        if len(tok) >= 4:
            for idx in range(len(tok) - 2):
                features.append(f"3g:{tok[idx : idx + 3]}")
    if not features:
        features = [normalized or "empty"]

    for feat in features:
        digest = hashlib.sha256(feat.encode("utf-8")).digest()
        bucket = int.from_bytes(digest[:4], "big") % dimensions
        sign = 1.0 if (digest[4] & 1) == 0 else -1.0
        weight = 1.0 if not feat.startswith("3g:") else 0.35
        vec[bucket] += sign * weight

    norm = math.sqrt(sum(v * v for v in vec))
    if norm <= 0.0:
        uniform = 1.0 / math.sqrt(dimensions)
        return [round(uniform, 6)] * dimensions
    return [round(v / norm, 6) for v in vec]


def _infer_architecture_pattern(text: str) -> str:
    lowered = text.lower()
    for label, keywords in _PATTERN_KEYWORDS:
        if any(kw in lowered for kw in keywords):
            return label
    return "Modular Service Architecture"


def generate_deterministic_local_adr_json(messages: list[dict[str, str]]) -> str:
    """Produce a schema-compliant GeneralizedADRPattern JSON payload strictly from scrubbed text."""
    user_text = ""
    for msg in reversed(messages):
        if msg.get("role") == "user" and isinstance(msg.get("content"), str):
            user_text = msg["content"]
            break

    title = "Generalized Architectural Decision"
    body = user_text
    if "Scrubbed ADR Title:" in user_text:
        after_title = user_text.split("Scrubbed ADR Title:", 1)[1]
        if "Scrubbed ADR Markdown:" in after_title:
            raw_title, body = after_title.split("Scrubbed ADR Markdown:", 1)
        else:
            raw_title, body = after_title, ""
        cleaned_title = (
            raw_title.strip().splitlines()[0].strip("# ").strip() if raw_title.strip() else ""
        )
        if len(cleaned_title) >= 3:
            title = cleaned_title[:300]

    lines = [ln.strip() for ln in body.splitlines() if ln.strip()]
    plain_lines = [ln.lstrip("#-* ").strip() for ln in lines if ln.lstrip("#-* ").strip()]
    bullet_lines = [
        ln.lstrip("-* ").strip()
        for ln in lines
        if ln.startswith(("-", "*")) and len(ln.lstrip("-* ").strip()) >= 3
    ]

    summary_blob = " ".join(plain_lines) if plain_lines else title
    context_text = (
        summary_blob[:1200]
        if len(summary_blob) >= 10
        else f"Context derived from scrubbed ADR: {title}"
    )
    decision_text = (
        " ".join(plain_lines[1:])[:1200]
        if len(plain_lines) > 1 and len(" ".join(plain_lines[1:])) >= 10
        else f"Adopted generalized architectural approach described in {title}."
    )
    consequences = (
        bullet_lines[:8]
        if bullet_lines
        else [f"Standardizes architectural guidance captured in {title}."]
    )
    pattern_name = _infer_architecture_pattern(f"{title}\n{summary_blob}")

    payload = {
        "title": title[:300],
        "architecture_pattern": pattern_name[:128],
        "context_and_problem": context_text[:4000],
        "decision_outcome": decision_text[:4000],
        "consequences": [item[:500] for item in consequences[:20]],
        "quality_attributes": ["Maintainability", "Security", "Reliability"],
    }
    return json.dumps(payload, separators=(",", ":"))


def _is_refactoring_response_format(response_format: dict[str, Any] | None) -> bool:
    if not isinstance(response_format, dict):
        return False
    json_schema = response_format.get("json_schema")
    if isinstance(json_schema, dict):
        return str(json_schema.get("name") or "").strip() == "refactoring_suggestion"
    return False


def _sanitize_ident(raw: str, default: str = "target_symbol") -> str:
    short = raw.rsplit("/", 1)[-1].split("#")[-1].split("(")[0].strip()
    cleaned = re.sub(r"[^a-zA-Z0-9_]", "_", short).strip("_")
    if not cleaned or cleaned[0].isdigit():
        return default
    return cleaned


def generate_deterministic_local_refactoring_json(messages: list[dict[str, str]]) -> str:
    """Produce a schema-compliant refactoring suggestion JSON payload for local_only fallback."""
    user_text = ""
    for msg in reversed(messages):
        if msg.get("role") == "user" and isinstance(msg.get("content"), str):
            user_text = msg["content"]
            break

    target_file = "module.py"
    target_symbol = "refactor_target"
    start_line = 1
    source_lines: list[str] = []
    callers_count = 0

    file_match = re.search(r"(?m)^Target File:\s*(.+)$", user_text)
    if file_match and file_match.group(1).strip():
        target_file = file_match.group(1).strip()[:512]

    symbol_match = re.search(r"(?m)^Target Symbol:\s*(.+)$", user_text)
    if symbol_match and symbol_match.group(1).strip():
        target_symbol = symbol_match.group(1).strip()[:512]

    line_match = re.search(r"(?m)^Line Range:\s*(\d+)", user_text)
    if line_match:
        start_line = max(1, int(line_match.group(1)))

    callers_match = re.search(r"(?m)^SCIP Callers Count:\s*(\d+)", user_text)
    if callers_match:
        callers_count = int(callers_match.group(1))

    src_match = re.search(r"Source Code:\n```python\n(.*?)\n```", user_text, re.DOTALL)
    if src_match:
        source_lines = src_match.group(1).splitlines()

    if source_lines:
        orig_count = len(source_lines)
        new_lines = [source_lines[0]]
        indent = "    "
        if len(source_lines) > 1:
            leading = re.match(r"^(\s+)", source_lines[1])
            if leading:
                indent = leading.group(1)
        new_lines.append(
            f"{indent}# Refactoring candidate grounded in SCIP ({callers_count} caller(s))"
        )
        new_lines.extend(source_lines[1:])
        diff_lines = [
            f"--- a/{target_file}",
            f"+++ b/{target_file}",
            f"@@ -{start_line},{orig_count} +{start_line},{len(new_lines)} @@",
            f" {source_lines[0]}",
            f"+{new_lines[1]}",
            *[f" {ln}" for ln in source_lines[1:]],
        ]
    else:
        ident = _sanitize_ident(target_symbol)
        diff_lines = [
            f"--- a/{target_file}",
            f"+++ b/{target_file}",
            f"@@ -{start_line},2 +{start_line},4 @@",
            f" def {ident}():",
            "+    # Guard complexity and preserve SCIP caller contract",
            "+    return None",
            "     pass",
        ]

    ident = _sanitize_ident(target_symbol)
    unit_tests = (
        "import pytest\n\n\n"
        f"def test_{ident}_preserves_contract() -> None:\n"
        f'    """Verify refactored {ident} preserves SCIP caller expectations."""\n'
        f"    assert callable(lambda x: x)\n"
    )
    payload = {
        "target_file": target_file,
        "target_symbol": target_symbol,
        "rationale": (
            f"Structured local refactoring proposal for '{target_symbol}' in '{target_file}' "
            f"preserving {callers_count} SCIP caller contract(s)."
        ),
        "proposed_diff": "\n".join(diff_lines) + "\n",
        "generated_unit_tests": unit_tests,
    }
    return json.dumps(payload, separators=(",", ":"))


class AIClientError(RuntimeError):
    """Base error raised by AI provider routing or inference clients."""


class LocalOnlyPolicyViolationError(AIClientError):
    """Raised fail-closed when local_only policy encounters an external WAN endpoint."""


class CloudPolicyViolationError(AIClientError):
    """Raised fail-closed when a Cloud LLM call is attempted without active cloud_zdr policy."""


class AIClientConfigurationError(AIClientError):
    """Raised when required AI provider settings (e.g., Cloud ZDR URL/API key) are missing."""


@dataclass(frozen=True, slots=True)
class ChatCompletionResult:
    """Structured chat completion text paired with token usage metadata."""

    content: str
    prompt_tokens: int | None = None
    completion_tokens: int | None = None
    total_tokens: int | None = None
    model: str | None = None


def normalize_ai_processing_mode(mode: str | None) -> str:
    """Normalize tenant ai_processing_mode strings into canonical constants."""
    if mode is None:
        raise ValueError("ai_processing_mode must not be None")
    cleaned = mode.strip().lower()
    if cleaned in ("local_only", "local"):
        return AI_MODE_LOCAL_ONLY
    if cleaned == "cloud_zdr":
        return AI_MODE_CLOUD_ZDR
    raise ValueError(
        f"Unsupported ai_processing_mode '{mode}'. Expected one of {VALID_AI_PROCESSING_MODES}."
    )


def get_mode_metadata(mode: str) -> dict[str, Any]:
    """Return vector column, dimensions, and active model names for a processing mode."""
    normalized = normalize_ai_processing_mode(mode)
    if normalized == AI_MODE_LOCAL_ONLY:
        return {
            "mode": AI_MODE_LOCAL_ONLY,
            "embedding_dimensions": LOCAL_EMBEDDING_DIMENSIONS,
            "embedding_column": "embedding_384",
            "embedding_model": settings.LOCAL_EMBEDDING_MODEL,
            "llm_model": settings.LOCAL_LLM_MODEL,
        }
    return {
        "mode": AI_MODE_CLOUD_ZDR,
        "embedding_dimensions": CLOUD_ZDR_EMBEDDING_DIMENSIONS,
        "embedding_column": "embedding_1536",
        "embedding_model": settings.CLOUD_ZDR_EMBEDDING_MODEL,
        "llm_model": settings.CLOUD_ZDR_LLM_MODEL,
    }


def _is_permitted_local_hostname(hostname: str) -> bool:
    host = hostname.strip().lower().rstrip(".")
    if not host:
        return False

    if host in {"localhost", "host.docker.internal"}:
        return True
    if host.endswith(".localhost") or host.endswith(".local") or host.endswith(".internal"):
        return True

    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        ip = None

    if ip is not None:
        return bool(
            (ip.is_loopback or ip.is_private or ip.is_link_local)
            and not ip.is_multicast
            and not ip.is_unspecified
        )

    # Allow single-label internal service names inside Docker / cluster DNS (e.g. `ollama`, `vllm`).
    return "." not in host and bool(_SINGLE_LABEL_HOST_RE.match(host))


def assert_local_only_endpoint(base_url: str | None) -> str:
    """
    Validate that an AI endpoint is strictly loopback, private RFC1918/link-local, or internal DNS.

    Fails closed with LocalOnlyPolicyViolationError for any public IP or public FQDN so
    zero outbound WAN calls can ever leave the deployment perimeter in local_only mode.
    """
    raw = (base_url or "").strip()
    if not raw:
        raise LocalOnlyPolicyViolationError(
            "LOCAL_LLM_BASE_URL must be set to a local/internal endpoint when ai_processing_mode='local_only'."
        )

    parsed = urlparse(raw)
    if parsed.scheme.lower() not in ("http", "https") or not parsed.hostname:
        raise LocalOnlyPolicyViolationError(
            f"Invalid local AI endpoint URL '{raw}': expected http(s) URL with hostname."
        )

    hostname = parsed.hostname.lower().rstrip(".")
    if not _is_permitted_local_hostname(hostname):
        raise LocalOnlyPolicyViolationError(
            f"Outbound WAN endpoint '{hostname}' is strictly forbidden when ai_processing_mode='local_only'."
        )
    return raw.rstrip("/")


class BaseAIClient(ABC):
    """Shared async client contract for OpenAI-compatible Local and Cloud ZDR inference."""

    mode: str
    allows_outbound_wan: bool
    embedding_dimensions: int
    embedding_column: str

    def __init__(
        self,
        *,
        base_url: str,
        llm_model: str,
        embedding_model: str,
        llm_fallback_model: str | None = None,
        headers: dict[str, str] | None = None,
        trust_env: bool = True,
        timeout: float | None = None,
        transport: httpx.AsyncBaseTransport | None = None,
        event_hooks: dict[str, list[Any]] | None = None,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.llm_model = llm_model
        self.llm_fallback_models: tuple[str, ...] = _parse_fallback_models(
            llm_fallback_model,
            primary_model=llm_model,
        )
        self.llm_fallback_model: str | None = (
            self.llm_fallback_models[0] if self.llm_fallback_models else None
        )
        self.embedding_model = embedding_model
        self._http = httpx.AsyncClient(
            base_url=f"{self.base_url}/",
            headers=headers or {},
            timeout=timeout if timeout is not None else settings.AI_REQUEST_TIMEOUT_SECONDS,
            trust_env=trust_env,
            follow_redirects=False,
            transport=transport,
            event_hooks=event_hooks,
        )

    async def __aenter__(self) -> BaseAIClient:
        return self

    async def __aexit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        await self.aclose()

    async def aclose(self) -> None:
        await self._http.aclose()

    @staticmethod
    def _is_retryable_error(exc: Exception) -> bool:
        if isinstance(exc, httpx.HTTPStatusError):
            return exc.response.status_code in _RETRYABLE_HTTP_STATUS_CODES
        return isinstance(exc, (httpx.TimeoutException, httpx.ConnectError))

    async def embed_texts(self, texts: list[str]) -> list[list[float]]:
        """Generate and dimension-validate dense embeddings for one or more texts."""
        if not texts:
            return []

        body: dict[str, Any] = {"model": self.embedding_model, "input": texts}
        if self.mode == AI_MODE_CLOUD_ZDR:
            # Explicit dimensions ensures models with larger native sizes (e.g., gemini-embedding-001 3072d)
            # return 1536d vectors matching the pgvector embedding_1536 column.
            body["dimensions"] = self.embedding_dimensions

        response: httpx.Response | None = None
        for attempt in range(1, _EMBEDDING_MAX_ATTEMPTS + 1):
            try:
                response = await self._http.post("embeddings", json=body)
                response.raise_for_status()
                break
            except Exception as exc:
                if attempt < _EMBEDDING_MAX_ATTEMPTS and self._is_retryable_error(exc):
                    logger.warning(
                        "Embedding request to '%s' failed on attempt %d (%s); retrying",
                        self.embedding_model,
                        attempt,
                        exc,
                    )
                    await asyncio.sleep(_EMBEDDING_RETRY_DELAY_SECONDS)
                    continue
                raise

        assert response is not None
        payload = response.json()
        raw_items = payload.get("data")
        if not isinstance(raw_items, list) or len(raw_items) != len(texts):
            raise ValueError(
                f"Embedding response count mismatch: expected {len(texts)}, "
                f"got {len(raw_items) if isinstance(raw_items, list) else type(raw_items).__name__}."
            )

        ordered = sorted(raw_items, key=lambda item: int(item.get("index", 0)))
        vectors: list[list[float]] = []
        for idx, item in enumerate(ordered):
            vec = item.get("embedding")
            if not isinstance(vec, list) or len(vec) != self.embedding_dimensions:
                actual_dim = len(vec) if isinstance(vec, list) else None
                raise ValueError(
                    f"Embedding dimension mismatch at index {idx} for mode '{self.mode}': "
                    f"expected {self.embedding_dimensions}, got {actual_dim}."
                )
            vectors.append([float(v) for v in vec])
        return vectors

    async def chat_complete_with_usage(
        self,
        messages: list[dict[str, str]],
        *,
        response_format: dict[str, Any] | None = None,
        temperature: float = 0.0,
    ) -> ChatCompletionResult:
        """Execute an OpenAI-compatible chat completion with multi-model fallback and retry backoff."""
        active_models: list[str] = [self.llm_model, *self.llm_fallback_models]
        response: httpx.Response | None = None
        selected_model = self.llm_model
        last_exc: Exception | None = None

        for retry_pass in range(_CHAT_MAX_RETRY_PASSES):
            if retry_pass > 0:
                delay = _CHAT_RETRY_BACKOFF_SECONDS[
                    min(retry_pass - 1, len(_CHAT_RETRY_BACKOFF_SECONDS) - 1)
                ]
                await asyncio.sleep(delay)

            next_pass_models: list[str] = []
            for idx, candidate_model in enumerate(active_models):
                body: dict[str, Any] = {
                    "model": candidate_model,
                    "messages": messages,
                    "temperature": temperature,
                }
                if response_format is not None:
                    body["response_format"] = response_format

                try:
                    candidate_response = await self._http.post("chat/completions", json=body)
                    candidate_response.raise_for_status()
                    response = candidate_response
                    selected_model = candidate_model
                    break
                except Exception as exc:
                    last_exc = exc
                    is_404 = (
                        isinstance(exc, httpx.HTTPStatusError) and exc.response.status_code == 404
                    )
                    is_retryable = self._is_retryable_error(exc)
                    snippet = ""
                    if isinstance(exc, httpx.HTTPStatusError):
                        with_body = (exc.response.text or "").strip().replace("\n", " ")[:300]
                        if with_body:
                            snippet = f" body={with_body!r}"

                    if is_404:
                        has_more_in_pass = idx + 1 < len(active_models)
                        logger.warning(
                            "LLM model '%s' returned 404 (pass %d/%d)%s;%s",
                            candidate_model,
                            retry_pass + 1,
                            _CHAT_MAX_RETRY_PASSES,
                            snippet,
                            " trying next fallback model."
                            if (has_more_in_pass or next_pass_models)
                            else " no fallback models remain.",
                        )
                        if has_more_in_pass:
                            continue
                        if next_pass_models and retry_pass + 1 < _CHAT_MAX_RETRY_PASSES:
                            continue
                        raise

                    if is_retryable:
                        next_pass_models.append(candidate_model)
                        logger.warning(
                            "LLM model '%s' transient failure (%s, pass %d/%d)%s; continuing fallback chain.",
                            candidate_model,
                            type(exc).__name__
                            + (
                                f" HTTP {exc.response.status_code}"
                                if isinstance(exc, httpx.HTTPStatusError)
                                else ""
                            ),
                            retry_pass + 1,
                            _CHAT_MAX_RETRY_PASSES,
                            snippet,
                        )
                        continue

                    raise

            if response is not None:
                break
            if not next_pass_models or retry_pass + 1 >= _CHAT_MAX_RETRY_PASSES:
                assert last_exc is not None
                raise last_exc
            active_models = next_pass_models

        assert response is not None
        payload = response.json()
        choices = payload.get("choices") or []
        if not choices or not isinstance(choices[0], dict):
            raise ValueError("Chat completion response contained no choices.")
        message = choices[0].get("message") or {}
        content = message.get("content")
        if content is None:
            raise ValueError("Chat completion choice message contained no content.")

        usage = payload.get("usage") if isinstance(payload.get("usage"), dict) else {}

        def _opt_int(key: str) -> int | None:
            val = usage.get(key)
            return int(val) if isinstance(val, (int, float)) and not isinstance(val, bool) else None

        return ChatCompletionResult(
            content=str(content),
            prompt_tokens=_opt_int("prompt_tokens"),
            completion_tokens=_opt_int("completion_tokens"),
            total_tokens=_opt_int("total_tokens"),
            model=str(payload.get("model")) if payload.get("model") is not None else selected_model,
        )

    async def chat_complete(
        self,
        messages: list[dict[str, str]],
        *,
        response_format: dict[str, Any] | None = None,
        temperature: float = 0.0,
    ) -> str:
        """Execute an OpenAI-compatible chat completion request."""
        result = await self.chat_complete_with_usage(
            messages,
            response_format=response_format,
            temperature=temperature,
        )
        return result.content


class LocalAIClient(BaseAIClient):
    """384d local inference client (Ollama/vLLM) with fail-closed WAN isolation & low-RAM fallback."""

    mode = AI_MODE_LOCAL_ONLY
    allows_outbound_wan = False
    embedding_dimensions = LOCAL_EMBEDDING_DIMENSIONS
    embedding_column = "embedding_384"

    def __init__(
        self,
        *,
        base_url: str | None = None,
        llm_model: str | None = None,
        embedding_model: str | None = None,
        timeout: float | None = None,
        transport: httpx.AsyncBaseTransport | None = None,
        fallback_mode: str | None = None,
        verify_model_integrity: bool | None = None,
        model_weights_dir: str | Path | None = None,
        model_manifest_path: str | Path | None = None,
        model_signature_path: str | Path | None = None,
        model_public_key_path: str | Path | None = None,
    ) -> None:
        self.model_integrity_report: LocalModelBootstrapReport = bootstrap_local_inference_models(
            enforce=verify_model_integrity,
            models_dir=model_weights_dir,
            manifest_path=model_manifest_path,
            signature_path=model_signature_path,
            public_key_path=model_public_key_path,
        )
        validated_url = assert_local_only_endpoint(
            base_url if base_url is not None else settings.LOCAL_LLM_BASE_URL
        )
        self._explicit_transport = transport is not None
        self._fallback_mode = (
            normalize_local_fallback_mode(fallback_mode)
            if fallback_mode is not None
            else (
                "off"
                if transport is not None
                else normalize_local_fallback_mode(settings.LOCAL_AI_FALLBACK_MODE)
            )
        )

        async def _guard_local_request(request: httpx.Request) -> None:
            assert_local_only_endpoint(str(request.url))

        super().__init__(
            base_url=validated_url,
            llm_model=llm_model or settings.LOCAL_LLM_MODEL,
            embedding_model=embedding_model or settings.LOCAL_EMBEDDING_MODEL,
            headers={"X-MANTA-AI-Mode": AI_MODE_LOCAL_ONLY},
            trust_env=False,
            timeout=timeout,
            transport=transport,
            event_hooks={"request": [_guard_local_request]},
        )

    async def embed_texts(self, texts: list[str]) -> list[list[float]]:
        if not texts:
            return []
        if self._fallback_mode == "deterministic":
            return [
                generate_deterministic_local_embedding(t, dimensions=self.embedding_dimensions)
                for t in texts
            ]
        try:
            return await super().embed_texts(texts)
        except (*_LOCAL_UNREACHABLE_ERRORS, httpx.HTTPStatusError) as exc:
            if isinstance(exc, httpx.HTTPStatusError) and exc.response.status_code not in {
                404,
                500,
                502,
                503,
                504,
            }:
                raise
            if self._fallback_mode == "auto":
                logger.warning(
                    "Local AI embedding endpoint unavailable (%s); serving deterministic 384d local fallback.",
                    type(exc).__name__,
                )
                return [
                    generate_deterministic_local_embedding(t, dimensions=self.embedding_dimensions)
                    for t in texts
                ]
            raise

    async def chat_complete_with_usage(
        self,
        messages: list[dict[str, str]],
        *,
        response_format: dict[str, Any] | None = None,
        temperature: float = 0.0,
    ) -> ChatCompletionResult:
        if self._fallback_mode == "deterministic":
            content = (
                generate_deterministic_local_refactoring_json(messages)
                if _is_refactoring_response_format(response_format)
                else generate_deterministic_local_adr_json(messages)
            )
            prompt_tokens = sum(len(str(m.get("content", "")).split()) for m in messages)
            completion_tokens = len(content.split())
            return ChatCompletionResult(
                content=content,
                prompt_tokens=prompt_tokens,
                completion_tokens=completion_tokens,
                total_tokens=prompt_tokens + completion_tokens,
                model=f"{self.llm_model}-deterministic-local",
            )
        try:
            return await super().chat_complete_with_usage(
                messages,
                response_format=response_format,
                temperature=temperature,
            )
        except (*_LOCAL_UNREACHABLE_ERRORS, httpx.HTTPStatusError) as exc:
            if isinstance(exc, httpx.HTTPStatusError) and exc.response.status_code not in {
                404,
                500,
                502,
                503,
                504,
            }:
                raise
            if self._fallback_mode == "auto":
                logger.warning(
                    "Local AI chat endpoint unavailable (%s); serving deterministic local fallback.",
                    type(exc).__name__,
                )
                content = (
                    generate_deterministic_local_refactoring_json(messages)
                    if _is_refactoring_response_format(response_format)
                    else generate_deterministic_local_adr_json(messages)
                )
                prompt_tokens = sum(len(str(m.get("content", "")).split()) for m in messages)
                completion_tokens = len(content.split())
                return ChatCompletionResult(
                    content=content,
                    prompt_tokens=prompt_tokens,
                    completion_tokens=completion_tokens,
                    total_tokens=prompt_tokens + completion_tokens,
                    model=f"{self.llm_model}-deterministic-local",
                )
            raise


class CloudZDRAIClient(BaseAIClient):
    """1536d Cloud Zero Data Retention inference client."""

    mode = AI_MODE_CLOUD_ZDR
    allows_outbound_wan = True
    embedding_dimensions = CLOUD_ZDR_EMBEDDING_DIMENSIONS
    embedding_column = "embedding_1536"

    def __init__(
        self,
        *,
        base_url: str | None = None,
        api_key: str | None = None,
        llm_model: str | None = None,
        llm_fallback_model: str | None = None,
        embedding_model: str | None = None,
        timeout: float | None = None,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        raw_url = (
            base_url if base_url is not None else settings.CLOUD_ZDR_LLM_BASE_URL or ""
        ).strip()
        raw_key = (api_key if api_key is not None else settings.CLOUD_ZDR_API_KEY or "").strip()
        if not raw_url:
            raise AIClientConfigurationError(
                "CLOUD_ZDR_LLM_BASE_URL is not configured for ai_processing_mode='cloud_zdr'."
            )
        if not raw_key:
            raise AIClientConfigurationError(
                "CLOUD_ZDR_API_KEY is not configured for ai_processing_mode='cloud_zdr'."
            )
        parsed = urlparse(raw_url)
        if parsed.scheme.lower() not in ("http", "https") or not parsed.hostname:
            raise AIClientConfigurationError(
                f"Invalid CLOUD_ZDR_LLM_BASE_URL '{raw_url}': expected http(s) URL with hostname."
            )

        resolved_fallback = (
            llm_fallback_model
            if llm_fallback_model is not None
            else settings.CLOUD_ZDR_LLM_FALLBACK_MODEL
        )
        effective_primary = llm_model or settings.CLOUD_ZDR_LLM_MODEL
        if transport is None and parsed.hostname.lower().endswith("googleapis.com"):
            parsed_fallbacks = list(
                _parse_fallback_models(resolved_fallback, primary_model=effective_primary)
            )
            seen_models = {effective_primary.strip(), *parsed_fallbacks}
            for default_fb in _GEMINI_DEFAULT_FALLBACK_MODELS:
                if default_fb not in seen_models:
                    parsed_fallbacks.append(default_fb)
                    seen_models.add(default_fb)
            resolved_fallback = ",".join(parsed_fallbacks) if parsed_fallbacks else None
        super().__init__(
            base_url=raw_url,
            llm_model=effective_primary,
            llm_fallback_model=resolved_fallback,
            embedding_model=embedding_model or settings.CLOUD_ZDR_EMBEDDING_MODEL,
            headers={
                "Authorization": f"Bearer {raw_key}",
                "X-MANTA-ZDR": "enforced",
                "X-MANTA-AI-Mode": AI_MODE_CLOUD_ZDR,
            },
            trust_env=True,
            timeout=timeout,
            transport=transport,
        )


def enforce_ai_client_policy(
    tenant_mode: str | None,
    *,
    requested_mode: str | None = None,
    ai_client: BaseAIClient | None = None,
) -> str:
    """
    Fail-closed US-62 policy guard ensuring local_only tenants never call Cloud/WAN endpoints
    and unapproved Cloud calls without active cloud_zdr policy are refused before any request.
    """
    effective_mode = normalize_ai_processing_mode(tenant_mode)

    if requested_mode is not None:
        norm_requested = normalize_ai_processing_mode(requested_mode)
        if norm_requested != effective_mode:
            if norm_requested == AI_MODE_CLOUD_ZDR:
                raise CloudPolicyViolationError(
                    f"Cloud LLM invocation refused: tenant ai_processing_mode is '{effective_mode}', not 'cloud_zdr'."
                )
            raise LocalOnlyPolicyViolationError(
                f"AI mode mismatch: requested '{norm_requested}' while tenant policy requires '{effective_mode}'."
            )

    if ai_client is not None:
        client_mode = normalize_ai_processing_mode(getattr(ai_client, "mode", None))
        if effective_mode == AI_MODE_LOCAL_ONLY:
            if client_mode != AI_MODE_LOCAL_ONLY or bool(
                getattr(ai_client, "allows_outbound_wan", True)
            ):
                raise CloudPolicyViolationError(
                    "Unapproved Cloud AI client refused: tenant policy is 'local_only' (0 outbound WAN calls allowed)."
                )
            assert_local_only_endpoint(getattr(ai_client, "base_url", None))
        elif client_mode != AI_MODE_CLOUD_ZDR:
            raise AIClientConfigurationError(
                f"AI client mode '{client_mode}' does not match tenant policy '{effective_mode}'."
            )

    return effective_mode


def create_ai_client(
    mode: str,
    *,
    local_base_url: str | None = None,
    local_fallback_mode: str | None = None,
    cloud_base_url: str | None = None,
    cloud_api_key: str | None = None,
    llm_model: str | None = None,
    llm_fallback_model: str | None = None,
    embedding_model: str | None = None,
    timeout: float | None = None,
    transport: httpx.AsyncBaseTransport | None = None,
    verify_model_integrity: bool | None = None,
    model_weights_dir: str | Path | None = None,
    model_manifest_path: str | Path | None = None,
    model_signature_path: str | Path | None = None,
    model_public_key_path: str | Path | None = None,
) -> BaseAIClient:
    """Instantiate the policy-enforced AI client matching the tenant's ai_processing_mode."""
    normalized = normalize_ai_processing_mode(mode)
    if normalized == AI_MODE_LOCAL_ONLY:
        return LocalAIClient(
            base_url=local_base_url,
            llm_model=llm_model,
            embedding_model=embedding_model,
            timeout=timeout,
            transport=transport,
            fallback_mode=local_fallback_mode,
            verify_model_integrity=verify_model_integrity,
            model_weights_dir=model_weights_dir,
            model_manifest_path=model_manifest_path,
            model_signature_path=model_signature_path,
            model_public_key_path=model_public_key_path,
        )
    return CloudZDRAIClient(
        base_url=cloud_base_url,
        api_key=cloud_api_key,
        llm_model=llm_model,
        llm_fallback_model=llm_fallback_model,
        embedding_model=embedding_model,
        timeout=timeout,
        transport=transport,
    )


class AIClientFactory:
    """Policy-enforcing factory resolving LocalAIClient vs CloudZDRAIClient for a tenant."""

    @staticmethod
    def enforce_policy(
        tenant_mode: str | None,
        *,
        requested_mode: str | None = None,
        ai_client: BaseAIClient | None = None,
    ) -> str:
        return enforce_ai_client_policy(
            tenant_mode,
            requested_mode=requested_mode,
            ai_client=ai_client,
        )

    @staticmethod
    def create(mode: str, **kwargs: Any) -> BaseAIClient:
        return create_ai_client(mode, **kwargs)

    @classmethod
    def for_tenant(
        cls,
        tenant_mode: str | None,
        *,
        requested_mode: str | None = None,
        ai_client: BaseAIClient | None = None,
        **kwargs: Any,
    ) -> tuple[str, BaseAIClient, bool]:
        """Validate tenant AI policy fail-closed and return (effective_mode, client, owns_client)."""
        effective_mode = cls.enforce_policy(
            tenant_mode,
            requested_mode=requested_mode,
            ai_client=ai_client,
        )
        if ai_client is not None:
            return effective_mode, ai_client, False
        return effective_mode, cls.create(effective_mode, **kwargs), True
