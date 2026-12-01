"""The pull half of the conformance suite (D15) against the Django demo project.

Push is the demo's stand-in until #19 ports the commands app, so only the pull
checks must pass here; #19 and #20 add theirs to ``CHECKS``.
"""

import shutil
import subprocess
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[3]
CHECKS = ("ordering", "since", "tombstones", "epoch reset", "limit cap")


@pytest.mark.django_db(transaction=True)
def test_the_pull_checks_pass(live_server: object) -> None:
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
