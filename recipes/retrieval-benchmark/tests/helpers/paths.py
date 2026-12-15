"""Absolute paths of the recipe folder and its frozen files, plus fixture loaders."""

import json
from pathlib import Path

FOLDER = Path(__file__).resolve().parent.parent.parent
FIXTURES = FOLDER / "fixtures"
SCORE = FOLDER / "score.py"
VERIFY_MAPPING = FOLDER / "verify_mapping.py"
BENCHMARK = FOLDER / "BENCHMARK.md"


def load(name):
    return json.loads((FIXTURES / name).read_text(encoding="utf-8"))


def corpus():
    """The 19 corpus records, in file order."""
    return load("corpus.json")


def questions():
    """The 10 questions, in file order."""
    return load("questions.json")


def contract_cases():
    """Danny's hand-authored contract observations, by case_id."""
    return {case["case_id"]: case for case in load("contract-observations.json")["cases"]}
