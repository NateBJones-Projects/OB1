"""Acceptance: the shipped v1 run directories under results/ (spec US3, FR-017, FR-026)."""

import hashlib
import json

import pytest

from tests.helpers import paths

RESULTS = paths.FOLDER / "results"
RUNS = ("v1-cloud", "v1-selfhosted")


def sha256_file(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


@pytest.mark.parametrize("run", RUNS)
def test_A17_each_shipped_run_matches_the_digests_in_its_observations(run):
    run_dir = RESULTS / run
    provenance = json.loads((run_dir / "observations.json").read_text(encoding="utf-8"))["provenance"]

    assert provenance["capture_sha256"] == sha256_file(run_dir / "capture.json")
    assert provenance["mapping_sha256"] == sha256_file(run_dir / "verified-map.json")


README = paths.FOLDER / "README.md"
TABLE_ROWS = {"v1-cloud": "v1 Cloud", "v1-selfhosted": "v1 self-hosted"}
COLUMNS = {
    "Recall@5": "recall_at_5",
    "Recall@10": "recall_at_10",
    "Abstentions": "insufficient_evidence_accuracy",
    "Decisions": "decision_accuracy",
}


def readme_results_table():
    """The README's results table as {first cell: {header: cell}}."""
    lines = README.read_text(encoding="utf-8").split("## Results", 1)[1].splitlines()
    rows = [line for line in lines if line.startswith("|")]
    header = [cell.strip() for cell in rows[0].strip("|").split("|")]
    table = {}
    for row in rows[2:]:
        cells = [cell.strip() for cell in row.strip("|").split("|")]
        table[cells[0]] = dict(zip(header, cells))
    return table


def fraction(rate):
    numerator = rate["numerator"]
    if numerator == int(numerator):
        numerator = int(numerator)
    return "%s/%s" % (numerator, rate["denominator"])


@pytest.mark.parametrize("run", RUNS)
def test_A18_the_readme_results_table_equals_each_shipped_report(run):
    metrics = json.loads((RESULTS / run / "report.json").read_text(encoding="utf-8"))["metrics"]
    row = readme_results_table()[TABLE_ROWS[run]]

    assert {column: row[column] for column in COLUMNS} == {
        column: fraction(metrics[metric]) for column, metric in COLUMNS.items()
    }
