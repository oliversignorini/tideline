"""The whole conformance suite (D15) against the Django demo project, served
over ASGI by uvicorn as the stream needs (``demo/asgi.py``): once with the
in-process broker and once with Redis, when one answers at
``TIDELINE_TEST_REDIS_URL`` (default ``redis://127.0.0.1:6379/15``).
"""

import os
import shutil
import socket
import subprocess
import sys
import time
from collections.abc import Iterator
from pathlib import Path

import pytest
from redis import Redis
from redis.exceptions import RedisError

DJANGO = Path(__file__).resolve().parents[1]
REPO = DJANGO.parents[1]
REDIS_URL = os.environ.get("TIDELINE_TEST_REDIS_URL", "redis://127.0.0.1:6379/15")


def _redis_up() -> bool:
    try:
        return bool(Redis.from_url(REDIS_URL, socket_connect_timeout=1).ping())
    except RedisError:
        return False


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


@pytest.fixture(params=["local", "redis"])
def demo(request: pytest.FixtureRequest, tmp_path: Path) -> Iterator[str]:
    """The demo on a fresh database under uvicorn; yields its tideline base URL."""
    env = {**os.environ, "TIDELINE_DEMO_DB": str(tmp_path / "demo.sqlite3")}
    env.pop("TIDELINE_REDIS_URL", None)
    if request.param == "redis":
        if not _redis_up():
            pytest.skip(f"no Redis at {REDIS_URL}")
        env["TIDELINE_REDIS_URL"] = REDIS_URL
    python = sys.executable
    subprocess.run([python, "manage.py", "migrate"], cwd=DJANGO, env=env, check=True)
    port = _free_port()
    server = subprocess.Popen(
        [python, "-m", "uvicorn", "demo.asgi:application", "--port", str(port)],
        cwd=DJANGO,
        env=env,
    )
    try:
        deadline = time.monotonic() + 30
        while True:
            try:
                socket.create_connection(("127.0.0.1", port), timeout=1).close()
                break
            except OSError:
                assert server.poll() is None, "uvicorn exited"
                assert time.monotonic() < deadline, "uvicorn didn't start"
                time.sleep(0.2)
        yield f"http://127.0.0.1:{port}/tideline"
    finally:
        server.kill()
        server.wait()


def test_the_whole_suite_passes(demo: str) -> None:
    node = shutil.which("node")
    assert node, "the conformance suite runs on node (pnpm bootstrap)"
    run = subprocess.run(
        [node, "packages/protocol/src/bin/conformance.ts", demo],
        cwd=REPO,
        # Per-row visibility (#48) and partial sync (#50) are not in this adapter yet: their
        # follow-ups (#88 for visibility, #99 for partial sync) drop these skips, and #124 the
        # compacted log's (#52).
        env={
            **os.environ,
            "TIDELINE_SKIP_CHECKS": "filtered pull,revoked row,granted row,unseen row write,"
            "windowed bootstrap,entering a window,leaving a window,on-demand fetch,unasked kind,"
            "compacted bootstrap,re-created row,tombstone horizon",
        },
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=300,
    )
    assert run.returncode == 0, run.stdout + run.stderr
    assert "✓ stream poke" in run.stdout.splitlines(), run.stdout
