"""The conformance suite (D15) against the Django demo project, all but the
stream: #20 adds the stream route, then "stream poke" and "invalid input" join
``CHECKS``. Until then "invalid input" must fail only on its last step, the
stream query, after its pull and push steps pass.
"""

import shutil
import subprocess
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[3]
CHECKS = (
    "ordering",
    "since",
    "tombstones",
    "replayed command ids",
    "version conflicts",
    "epoch reset",
    "scope isolation",
    "write permission",
    "batch too large",
    "unknown command",
    "limit cap",
)
NO_STREAM_YET = "✗ invalid input: expected 400 invalid_request, got 404"


@pytest.mark.django_db(transaction=True)
def test_every_check_but_the_stream_passes(live_server: object) -> None:
    node = shutil.which("node")
    assert node, "the conformance suite runs on node (pnpm bootstrap)"
    run = subprocess.run(
        [node, "packages/protocol/src/bin/conformance.ts", f"{live_server}/tideline"],
        cwd=REPO,
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=300,
    )
    passed = {line[2:] for line in run.stdout.splitlines() if line.startswith("✓ ")}
    failing = [name for name in CHECKS if name not in passed]
    assert not failing, run.stdout + run.stderr
    assert NO_STREAM_YET in run.stdout.splitlines(), run.stdout
