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
