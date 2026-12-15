"""Danny Mitchell's frozen scorer, characterized through its entry points (US1).

These pass against untouched code by design; each is verified by a recorded
mutant of a copy of score.py (tasks T013), never by editing score.py.
"""

import json
import subprocess
import sys

from tests.helpers import paths

SAMPLE_REPORT = paths.FOLDER / "sample-report.json"
DANNY_TEST_COUNT = 12


def test_A1_default_score_run_prints_the_sample_report():
    run = subprocess.run([sys.executable, "-I", "-B", str(paths.SCORE)], capture_output=True, text=True)

    assert run.returncode == 0, run.stderr
    assert json.loads(run.stdout) == json.loads(SAMPLE_REPORT.read_text(encoding="utf-8"))


def test_A2_pytest_collects_and_passes_dannys_twelve_tests_unchanged():
    run = subprocess.run(
        [sys.executable, "-B", "-m", "pytest", "-q", "-p", "no:cacheprovider", "test_score.py"],
        cwd=paths.FOLDER, capture_output=True, text=True,
    )

    assert run.returncode == 0, run.stdout
    assert f"{DANNY_TEST_COUNT} passed" in run.stdout.splitlines()[-1]
