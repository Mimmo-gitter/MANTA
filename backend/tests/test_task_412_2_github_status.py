"""TASK-412-2: manta/verification commit status + verified PR creation."""

import json
import uuid

import httpx
import pytest

from app.verification import github_status as gs
from app.verification.schemas import VerificationVerdict

VERIFIED = VerificationVerdict.VERIFIED_AGAINST_DEFINED_CHECKS
FAILED = VerificationVerdict.VERIFICATION_FAILED

DIFF = """--- a/app/a.py
+++ b/app/a.py
@@ -1,3 +1,3 @@
 def f():
-    return 1
+    return 2
 # end
"""


def _target():
    return gs.GithubTarget(full_name="acme/repo", default_branch="main", token="tok")


def _client(handler):
    return httpx.AsyncClient(transport=httpx.MockTransport(handler))


def test_state_mapping_and_target_url():
    assert gs.state_for_verdict(VERIFIED) == "success"
    assert gs.state_for_verdict(FAILED) == "failure"
    run_id = uuid.uuid4()
    assert gs.build_target_url(run_id).endswith(f"/verification/{run_id}")


@pytest.mark.asyncio
async def test_post_commit_status_payload():
    seen = {}

    def handler(request):
        seen["url"] = str(request.url)
        seen["body"] = json.loads(request.content)
        seen["auth"] = request.headers["Authorization"]
        return httpx.Response(201, json={})

    run_id = uuid.uuid4()
    async with _client(handler) as client:
        ok = await gs.post_commit_status(
            _target(),
            commit_sha="abc123",
            state="pending",
            description="x" * 300,
            run_id=run_id,
            client=client,
        )
    assert ok is True
    assert seen["url"].endswith("/repos/acme/repo/statuses/abc123")
    assert seen["body"]["context"] == "manta/verification"
    assert seen["body"]["state"] == "pending"
    assert len(seen["body"]["description"]) <= 140
    assert seen["body"]["target_url"].endswith(f"/verification/{run_id}")
    assert seen["auth"] == "Bearer tok"


@pytest.mark.asyncio
async def test_post_commit_status_failure_is_swallowed():
    async with _client(lambda r: httpx.Response(500)) as client:
        ok = await gs.post_commit_status(
            _target(),
            commit_sha="abc",
            state="success",
            description="d",
            run_id=uuid.uuid4(),
            client=client,
        )
    assert ok is False


def test_apply_hunks():
    original = "def f():\n    return 1\n# end\n"
    parsed = gs.parse_unified_diff(DIFF)
    assert gs.apply_hunks(original, parsed["app/a.py"]) == "def f():\n    return 2\n# end\n"
    with pytest.raises(gs.GithubPublishError):
        gs.apply_hunks("other\n", parsed["app/a.py"])


@pytest.mark.asyncio
async def test_pr_not_created_unless_verified():
    calls = []

    def handler(request):
        calls.append(request)
        return httpx.Response(500)

    async with _client(handler) as client:
        result = await gs.create_verified_pull_request(
            _target(),
            verdict=FAILED,
            suggestion_id=uuid.uuid4(),
            unified_diff=DIFF,
            run_id=uuid.uuid4(),
            commit_sha="abc",
            summary="s",
            client=client,
        )
    assert result is None
    assert calls == []


@pytest.mark.asyncio
async def test_pr_created_when_verified():
    log = []

    def handler(request):
        path = request.url.path
        log.append((request.method, path))
        if request.method == "GET" and path.endswith("/contents/app/a.py"):
            return httpx.Response(200, text="def f():\n    return 1\n# end\n")
        if path.endswith("/git/blobs"):
            return httpx.Response(201, json={"sha": "blob1"})
        if request.method == "GET" and "/git/commits/" in path:
            return httpx.Response(200, json={"tree": {"sha": "tree0"}})
        if path.endswith("/git/trees"):
            return httpx.Response(201, json={"sha": "tree1"})
        if path.endswith("/git/commits"):
            return httpx.Response(201, json={"sha": "commit1"})
        if path.endswith("/git/refs"):
            return httpx.Response(201, json={})
        if path.endswith("/pulls"):
            return httpx.Response(201, json={"number": 7, "html_url": "https://gh/pr/7"})
        return httpx.Response(404)

    async with _client(handler) as client:
        result = await gs.create_verified_pull_request(
            _target(),
            verdict=VERIFIED,
            suggestion_id=uuid.uuid4(),
            unified_diff=DIFF,
            run_id=uuid.uuid4(),
            commit_sha="abc",
            summary="ok",
            client=client,
        )
    assert result is not None
    assert result.number == 7
    assert result.branch.startswith("manta/refactor-")
    assert ("POST", "/repos/acme/repo/pulls") in log


@pytest.mark.asyncio
async def test_hooks_never_raise_without_credentials():
    class _Boom:
        def __call__(self, tenant_id):
            raise RuntimeError("db down")

    ok = await gs.publish_pending_status(
        tenant_id=uuid.uuid4(),
        repository_id=uuid.uuid4(),
        project_id=None,
        commit_sha="abc",
        run_id=uuid.uuid4(),
        tenant_session_factory=_Boom(),
    )
    assert ok is False
    pr = await gs.publish_final_status_and_pr(
        tenant_id=uuid.uuid4(),
        repository_id=uuid.uuid4(),
        project_id=None,
        commit_sha="abc",
        run_id=uuid.uuid4(),
        verdict=VERIFIED,
        summary="s",
        suggestion_id=None,
        unified_diff="",
        tenant_session_factory=_Boom(),
    )
    assert pr is None
