"""Score supplied rankings against the frozen synthetic retrieval fixtures."""

import argparse
import hashlib
import json
import math
from pathlib import Path
import re
import sys


FIXTURES = Path(__file__).resolve().parent / "fixtures"
RANK_LIMIT = 10
MAX_INPUT_BYTES = 256 * 1024
FROZEN = {
    "corpus": "82b4d1686dbc39f4f224d55bb5f886d8ce0845fb4be8cfcb8404f9bd8b728891",
    "questions": "fc6292aa25283bcd0043344805675353f19b68c22aa84cb930c2a6b58cac63ee",
    "judgments": "d6b186b60227260ffe4f7903b9485cbdd552be71810217adc7046bd75a25859d",
}
EXPOSURES = ("duplicate", "stale", "misleading")


class InvalidInput(ValueError):
    """A fixture or observation failed a scoring requirement."""


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise InvalidInput("JSON contains a repeated object key.")
        result[key] = value
    return result


def read_float(token):
    number = float(token)
    if not math.isfinite(number):
        raise InvalidInput("JSON numbers must be finite.")
    return number


def read_json(path):
    try:
        with path.open("rb") as stream:
            data = stream.read(MAX_INPUT_BYTES + 1)
        if len(data) > MAX_INPUT_BYTES:
            raise InvalidInput("JSON input exceeds 256 KiB.")
        return json.loads(data.decode("utf-8-sig"), object_pairs_hook=unique_object,
                          parse_float=read_float, parse_constant=read_float)
    except InvalidInput:
        raise
    except (OSError, ValueError, RecursionError):
        raise InvalidInput("Could not read valid UTF-8 JSON input.") from None


def fingerprint(value):
    encoded = json.dumps(value, ensure_ascii=True, allow_nan=False,
                         sort_keys=True, separators=(",", ":")).encode("ascii")
    return hashlib.sha256(encoded).hexdigest()


def load_fixtures():
    fixtures = {}
    for name, expected in FROZEN.items():
        data = read_json(FIXTURES / f"{name}.json")
        if fingerprint(data) != expected:
            raise InvalidInput("A frozen fixture fingerprint differs from v1.")
        fixtures[name] = data
    return fixtures


def has_fields(value, required, optional=()):
    return (isinstance(value, dict) and set(required) <= value.keys()
            and value.keys() <= set(required).union(optional))


def is_number(value):
    try:
        return type(value) in (int, float) and math.isfinite(value)
    except OverflowError:
        return False


def validate_source(provenance, settings):
    if not isinstance(provenance, dict):
        raise InvalidInput("Observation provenance is required.")
    kind = provenance.get("kind")
    if kind == "synthetic_contract":
        if provenance != {"kind": kind} or settings is not None:
            raise InvalidInput("Synthetic observations have no backend settings.")
        return
    if kind != "observed_rankings" or not has_fields(
        provenance, ("kind", "backend_revision", "capture_sha256", "mapping_sha256")
    ):
        raise InvalidInput("Observed rankings require revision and artifact fingerprints.")
    for field, pattern in (
        ("backend_revision", r"[0-9a-f]{40}"),
        ("capture_sha256", r"[0-9a-f]{64}"),
        ("mapping_sha256", r"[0-9a-f]{64}"),
    ):
        value = provenance[field]
        if not isinstance(value, str) or not re.fullmatch(pattern, value):
            raise InvalidInput("An observed-run provenance field has an invalid fingerprint.")
    if not has_fields(settings, ("limit", "threshold", "filter")):
        raise InvalidInput("Observed rankings require limit, threshold, and filter settings.")
    if type(settings["limit"]) is not int or settings["limit"] != RANK_LIMIT:
        raise InvalidInput("The v1 requested limit must be 10.")
    if not is_number(settings["threshold"]) or not 0 <= settings["threshold"] <= 1:
        raise InvalidInput("The threshold must be a number between 0 and 1.")
    if not isinstance(settings["filter"], dict):
        raise InvalidInput("The filter must be a JSON object.")


def observation_rows(observations, case_ids, record_ids):
    if not has_fields(observations, (
        "schema_version", "suite_fingerprints", "settings", "provenance", "cases"
    )):
        raise InvalidInput("Invalid observation envelope.")
    version = observations["schema_version"]
    if type(version) is not int or version != 1 or observations["suite_fingerprints"] != FROZEN:
        raise InvalidInput("Observation version or fixture fingerprints differ from v1.")
    validate_source(observations["provenance"], observations["settings"])
    entries = observations["cases"]
    if not isinstance(entries, list) or len(entries) != len(case_ids):
        raise InvalidInput("Provide one observation for each of the ten cases.")

    rows = {}
    for entry in entries:
        if not has_fields(entry, ("case_id", "status", "results", "reported_outcome")):
            raise InvalidInput("Invalid observation row.")
        case_id = entry["case_id"]
        if not isinstance(case_id, str) or case_id not in case_ids or case_id in rows:
            raise InvalidInput("Unknown or repeated case ID.")
        results = entry["results"]
        if not isinstance(results, list) or len(results) > RANK_LIMIT:
            raise InvalidInput("Each result list can contain at most ten rows.")
        outcome = entry["reported_outcome"]
        if entry["status"] == "error":
            if results or outcome is not None:
                raise InvalidInput("Error rows require empty results and a null outcome.")
        elif entry["status"] != "ok" or outcome not in ("supported", "insufficient_evidence"):
            raise InvalidInput("Successful rows require an explicit consumer outcome.")

        seen = set()
        for result in results:
            if not has_fields(result, ("record_id",), ("score",)):
                raise InvalidInput("A result must have a fixture ID and may have a score.")
            record_id = result["record_id"]
            if not isinstance(record_id, str) or record_id not in record_ids or record_id in seen:
                raise InvalidInput("Unknown or repeated result record ID.")
            if "score" in result and not is_number(result["score"]):
                raise InvalidInput("A supplied score must be a finite number.")
            seen.add(record_id)
        rows[case_id] = entry
    return rows


def rate(numerator, denominator):
    return {
        "numerator": numerator,
        "denominator": denominator,
        "value": numerator / denominator if denominator else None,
    }


def score_case(question, judgment, observation, groups):
    ranked_results = observation["results"]
    ranked_ids = [result["record_id"] for result in ranked_results]
    support = set(judgment["supporting_record_ids"])
    required_count = len({groups[record_id] for record_id in support})
    found = {}
    for rank, record_id in enumerate(ranked_ids, start=1):
        if record_id in support:
            found.setdefault(groups[record_id], rank)
    first_rank = min(found.values(), default=None)
    supported = required_count > 0 and len(found) == required_count
    insufficient = judgment["insufficient_evidence"]
    outcome = observation["reported_outcome"]
    correct = observation["status"] == "ok" and (
        (insufficient and outcome == "insufficient_evidence")
        or (supported and outcome == "supported")
    )

    slots = len(ranked_ids)
    distinct_groups = len({groups[record_id] for record_id in ranked_ids})
    stale = set(judgment["stale_or_contradicted_record_ids"])
    misleading = set(judgment["misleading_record_ids"])
    return {
        "case_id": question["case_id"],
        "category": question["category"],
        "status": observation["status"],
        "ranked_results": ranked_results,
        "reported_outcome": outcome,
        "insufficient_evidence": insufficient,
        "judged_support_complete": supported,
        "judged_decision_correct": correct,
        "recall_at_5": rate(sum(rank <= 5 for rank in found.values()), required_count),
        "recall_at_10": rate(len(found), required_count),
        "first_support_rank": first_rank,
        "reciprocal_rank_at_10": (1 / first_rank if first_rank else 0) if required_count else None,
        "duplicate_exposure_at_10": rate(slots - distinct_groups, slots),
        "stale_exposure_at_10": rate(sum(record_id in stale for record_id in ranked_ids), slots),
        "misleading_exposure_at_10": rate(sum(record_id in misleading for record_id in ranked_ids), slots),
    }


def summarize(cases, expected_count):
    answerable = [case for case in cases if not case["insufficient_evidence"]]
    unanswerable = [case for case in cases if case["insufficient_evidence"]]
    metrics = {}
    for key in ("recall_at_5", "recall_at_10"):
        metrics[key] = rate(sum(case[key]["value"] for case in answerable), len(answerable))
    metrics["mrr_at_10"] = rate(
        sum(case["reciprocal_rank_at_10"] for case in answerable), len(answerable)
    )
    slots = sum(len(case["ranked_results"]) for case in cases)
    for name in EXPOSURES:
        exposure = f"{name}_exposure_at_10"
        counts = [case[exposure]["numerator"] for case in cases]
        metrics[exposure] = rate(sum(counts), slots)
        metrics[f"{name}_slots_per_case_at_10"] = rate(sum(counts), expected_count)
        metrics[f"{name}_case_exposure_at_10"] = rate(sum(count > 0 for count in counts), expected_count)
    metrics["insufficient_evidence_accuracy"] = rate(
        sum(case["judged_decision_correct"] for case in unanswerable), len(unanswerable)
    )
    metrics["decision_accuracy"] = rate(sum(case["judged_decision_correct"] for case in cases), expected_count)
    metrics["error_cases"] = rate(sum(case["status"] == "error" for case in cases), expected_count)
    metrics["complete_case_coverage"] = rate(len(cases), expected_count)
    return metrics


def evaluate(fixtures, observations):
    groups = {record["id"]: record["duplicate_group"] for record in fixtures["corpus"]}
    judgments = {row["case_id"]: row for row in fixtures["judgments"]}
    rows = observation_rows(observations, judgments.keys(), groups.keys())
    cases = []
    for question in fixtures["questions"]:
        case_id = question["case_id"]
        cases.append(score_case(question, judgments[case_id], rows[case_id], groups))
    synthetic = observations["provenance"]["kind"] == "synthetic_contract"
    return {
        "schema_version": 1,
        "suite_version": "retrieval-v1",
        "suite_fingerprints": FROZEN,
        "evidence_class": "synthetic_contract" if synthetic else "supplied_observations_unverified",
        "actual_ranking_status": "not_collected" if synthetic else "unverified",
        "ranking_contract": {
            "maximum_ranked_results": RANK_LIMIT,
            "recall_cutoffs": [5, 10],
            "reciprocal_rank_cutoff": 10,
        },
        "settings": observations["settings"],
        "provenance": observations["provenance"],
        "metrics": summarize(cases, len(fixtures["questions"])),
        "cases": cases,
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--observations", type=Path,
                        default=FIXTURES / "contract-observations.json",
                        help="score one local observations file")
    args = parser.parse_args(argv)
    try:
        report = evaluate(load_fixtures(), read_json(args.observations))
    except InvalidInput as error:
        print(error, file=sys.stderr)
        return 2
    print(json.dumps(report, indent=2, allow_nan=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
