"""TASK-403-1: GitHub and Jira REST clients with exponential retry backoff on provider outages."""

import asyncio
import base64
import logging
import random
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime
from typing import Any

import httpx

logger = logging.getLogger("app.reconciliation.providers")

GITHUB_API_BASE_URL = "https://api.github.com"
REQUEST_TIMEOUT_SECONDS = 15.0
DEFAULT_MAX_ATTEMPTS = 5
BASE_DELAY_SECONDS = 1.0
MAX_DELAY_SECONDS = 30.0
GITHUB_PAGE_SIZE = 100
JIRA_PAGE_SIZE = 100
MAX_PAGES = 50

SleepFunc = Callable[[float], Awaitable[None]]


class ProviderOutageError(Exception):
    """The provider kept failing after every retry (5xx, 429, network)."""


class ProviderRequestError(Exception):
    """The provider rejected the request (bad token, not found); retrying cannot help."""

    def __init__(self, message: str, status_code: int | None = None) -> None:
        super().__init__(message)
        self.status_code = status_code


def compute_backoff_delay(attempt: int, retry_after: float | None = None) -> float:
    """Exponential delay: 1s, 2s, 4s, 8s ... capped at 30s. Honors Retry-After when larger."""
    delay = min(BASE_DELAY_SECONDS * (2**attempt), MAX_DELAY_SECONDS)
    if retry_after is not None:
        delay = max(delay, min(retry_after, MAX_DELAY_SECONDS))
    return delay


def _is_rate_limited(response: httpx.Response) -> bool:
    if response.status_code == 429:
        return True
    return response.status_code == 403 and response.headers.get("x-ratelimit-remaining") == "0"


async def request_with_backoff(
    client: httpx.AsyncClient,
    method: str,
    url: str,
    *,
    headers: dict[str, str],
    params: dict[str, Any] | None = None,
    max_attempts: int = DEFAULT_MAX_ATTEMPTS,
    sleep: SleepFunc = asyncio.sleep,
) -> httpx.Response:
    """Send a request, retrying outages (network errors, 429, 5xx) with exponential backoff."""
    last_error = "unknown"
    for attempt in range(max_attempts):
        retry_after: float | None = None
        try:
            response = await client.request(
                method,
                url,
                headers=headers,
                params=params,
                timeout=REQUEST_TIMEOUT_SECONDS,
            )
            if response.status_code < 400:
                return response
            if _is_rate_limited(response) or response.status_code >= 500:
                last_error = f"http_{response.status_code}"
                raw_retry_after = response.headers.get("Retry-After")
                if raw_retry_after:
                    try:
                        retry_after = float(raw_retry_after)
                    except ValueError:
                        retry_after = None
            else:
                raise ProviderRequestError(
                    f"{method} {url} failed with HTTP {response.status_code}",
                    response.status_code,
                )
        except (httpx.TimeoutException, httpx.TransportError) as exc:
            last_error = type(exc).__name__

        if attempt == max_attempts - 1:
            break
        delay = compute_backoff_delay(attempt, retry_after)
        delay += random.uniform(0, delay * 0.1)
        logger.warning(
            "provider outage (%s) on %s; retry %d/%d in %.1fs",
            last_error,
            url,
            attempt + 1,
            max_attempts - 1,
            delay,
        )
        await sleep(delay)

    raise ProviderOutageError(f"{url} unavailable after {max_attempts} attempts: {last_error}")


async def fetch_github_pull_requests(
    client: httpx.AsyncClient,
    *,
    token: str,
    repo_full_name: str,
    updated_since: datetime,
    max_attempts: int = DEFAULT_MAX_ATTEMPTS,
    sleep: SleepFunc = asyncio.sleep,
) -> list[dict[str, Any]]:
    """List PRs (open, closed and merged) updated since the cutoff, newest first."""
    headers = {
        "Authorization": f"Bearer {token}",
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
    }
    url = f"{GITHUB_API_BASE_URL}/repos/{repo_full_name}/pulls"
    cutoff_utc = (
        updated_since.replace(tzinfo=UTC)
        if updated_since.tzinfo is None
        else updated_since.astimezone(UTC)
    )
    cutoff_str = cutoff_utc.strftime("%Y-%m-%dT%H:%M:%SZ")
    collected: list[dict[str, Any]] = []

    for page in range(1, MAX_PAGES + 1):
        params = {
            "state": "all",
            "sort": "updated",
            "direction": "desc",
            "per_page": GITHUB_PAGE_SIZE,
            "page": page,
        }
        response = await request_with_backoff(
            client,
            "GET",
            url,
            headers=headers,
            params=params,
            max_attempts=max_attempts,
            sleep=sleep,
        )
        items = response.json()
        if not isinstance(items, list) or not items:
            break

        reached_cutoff = False
        for item in items:
            updated_at = str(item.get("updated_at") or "")
            if updated_at and updated_at < cutoff_str:
                reached_cutoff = True
                break
            collected.append(item)
        if reached_cutoff or len(items) < GITHUB_PAGE_SIZE:
            break
    return collected


async def fetch_jira_issues(
    client: httpx.AsyncClient,
    *,
    base_url: str,
    email: str,
    api_token: str,
    lookback_days: int,
    max_attempts: int = DEFAULT_MAX_ATTEMPTS,
    sleep: SleepFunc = asyncio.sleep,
) -> list[dict[str, Any]]:
    """List Jira issues updated within the lookback window using the enhanced JQL search."""
    url = f"{base_url.rstrip('/')}/rest/api/3/search/jql"
    basic = base64.b64encode(f"{email}:{api_token}".encode()).decode()
    auth_headers = {"Accept": "application/json", "Authorization": f"Basic {basic}"}
    jql = f"updated >= -{int(lookback_days)}d ORDER BY updated ASC"
    collected: list[dict[str, Any]] = []
    next_page_token: str | None = None

    for _ in range(MAX_PAGES):
        params: dict[str, Any] = {
            "jql": jql,
            "maxResults": JIRA_PAGE_SIZE,
            "fields": "*all",
        }
        if next_page_token:
            params["nextPageToken"] = next_page_token
        response = await request_with_backoff(
            client,
            "GET",
            url,
            headers=auth_headers,
            params=params,
            max_attempts=max_attempts,
            sleep=sleep,
        )
        body = response.json()
        collected.extend(body.get("issues", []))
        next_page_token = body.get("nextPageToken")
        if not next_page_token or body.get("isLast") is True:
            break
    return collected
