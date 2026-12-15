"""Deterministic tests for the standalone scorer."""

from pathlib import Path
import unittest

from score import FIXTURES, InvalidInput, evaluate, load_fixtures, rate, read_json


class ScoringTests(unittest.TestCase):
    def setUp(self):
        self.fixtures = load_fixtures()
        self.observations = read_json(FIXTURES / "contract-observations.json")

    def row(self, case_id):
        return next(row for row in self.observations["cases"] if row["case_id"] == case_id)

    def score(self):
        return evaluate(self.fixtures, self.observations)

    def case(self, case_id):
        return next(case for case in self.score()["cases"] if case["case_id"] == case_id)

    def test_frozen_reference_and_sample_report(self):
        self.assertEqual([len(self.fixtures[key]) for key in ("corpus", "questions", "judgments")],
                         [19, 10, 10])
        report = self.score()
        expected = {
            "recall_at_5": rate(5.5, 7),
            "recall_at_10": rate(7, 7),
            "mrr_at_10": rate(4, 7),
            "insufficient_evidence_accuracy": rate(2, 3),
            "decision_accuracy": rate(9, 10),
            "duplicate_exposure_at_10": rate(2, 29),
            "stale_exposure_at_10": rate(3, 29),
            "misleading_exposure_at_10": rate(8, 29),
        }
        for metric, value in expected.items():
            self.assertEqual(report["metrics"][metric], value, metric)
        sample = Path(__file__).with_name("sample-report.json")
        self.assertEqual(report, read_json(sample))

    def test_returned_order_overrides_scores_and_keeps_cutoff(self):
        ranking = self.row("c-exact")["results"]
        ranking[0]["score"] = 0.1
        ranking[-1]["score"] = 0.99
        case = self.case("c-exact")
        self.assertEqual(case["ranked_results"], ranking)
        self.assertEqual(case["first_support_rank"], 6)
        self.assertEqual(case["reciprocal_rank_at_10"], 1 / 6)
        self.assertEqual(case["recall_at_5"], rate(0, 1))
        self.assertEqual(case["recall_at_10"], rate(1, 1))
        ranking[4], ranking[5] = ranking[5], ranking[4]
        self.assertEqual(self.case("c-exact")["recall_at_5"], rate(1, 1))

    def test_equivalent_copies_take_slots_and_earn_one_support_unit(self):
        case = self.case("c-duplicates")
        self.assertEqual(case["first_support_rank"], 1)
        self.assertEqual(case["recall_at_10"], rate(1, 1))
        self.assertEqual(case["duplicate_exposure_at_10"], rate(1, 2))
        self.row("c-duplicates")["results"].pop(0)
        remaining = self.case("c-duplicates")
        self.assertEqual(remaining["recall_at_10"], rate(1, 1))
        self.assertEqual(remaining["duplicate_exposure_at_10"], rate(0, 1))

    def test_repeated_exact_result_id_is_rejected(self):
        ranking = self.row("c-duplicates")["results"]
        ranking[1] = ranking[0]
        with self.assertRaisesRegex(InvalidInput, "repeated result record ID"):
            self.score()

    def test_partial_support_has_recall_credit_but_no_decision_credit(self):
        ranking = self.row("c-multifact")["results"]
        self.assertEqual(self.case("c-multifact")["recall_at_5"], rate(1, 2))
        ranking.pop()
        case = self.case("c-multifact")
        self.assertEqual(case["recall_at_10"], rate(1, 2))
        self.assertFalse(case["judged_decision_correct"])

    def test_abstention_needs_explicit_outcome_and_success(self):
        self.assertFalse(self.case("c-unrelated")["judged_decision_correct"])
        self.row("c-missing")["results"] = []
        empty_success = self.case("c-missing")
        self.assertTrue(empty_success["judged_decision_correct"])
        self.assertEqual(empty_success["recall_at_10"], rate(0, 0))
        self.assertIsNone(empty_success["reciprocal_rank_at_10"])
        self.assertEqual(self.score()["metrics"]["insufficient_evidence_accuracy"], rate(2, 3))
        self.row("c-missing").update(status="error", reported_outcome=None)
        report = self.score()
        self.assertEqual(report["metrics"]["insufficient_evidence_accuracy"], rate(1, 3))
        self.assertEqual(report["metrics"]["error_cases"], rate(1, 10))
        self.assertEqual(report["metrics"]["complete_case_coverage"], rate(10, 10))

    def test_answerable_error_keeps_macro_denominator(self):
        self.row("c-exact").update(status="error", results=[], reported_outcome=None)
        case = self.case("c-exact")
        self.assertEqual(case["recall_at_10"], rate(0, 1))
        self.assertEqual(case["reciprocal_rank_at_10"], 0)
        self.assertEqual(self.score()["metrics"]["recall_at_10"], rate(6, 7))

    def test_unknown_result_id_is_rejected(self):
        self.row("c-exact")["results"][0]["record_id"] = "unmapped-id"
        with self.assertRaisesRegex(InvalidInput, "Unknown or repeated result record ID"):
            self.score()

    def test_score_must_fit_a_finite_number(self):
        result = self.row("c-exact")["results"][0]
        for invalid in (10 ** 400, float("inf"), True):
            with self.subTest(value=invalid):
                result["score"] = invalid
                with self.assertRaisesRegex(InvalidInput, "finite number"):
                    self.score()

    def test_eleven_rows_are_rejected(self):
        self.row("c-exact")["results"] = [
            {"record_id": record["id"]} for record in self.fixtures["corpus"][:11]
        ]
        with self.assertRaisesRegex(InvalidInput, "at most ten rows"):
            self.score()

    def test_missing_case_is_rejected(self):
        self.observations["cases"].pop()
        with self.assertRaisesRegex(InvalidInput, "each of the ten cases"):
            self.score()

    def test_observed_rankings_keep_reported_settings_and_unverified_label(self):
        provenance = {
            "kind": "observed_rankings",
            "backend_revision": "a" * 40,
            "capture_sha256": "b" * 64,
            "mapping_sha256": "c" * 64,
        }
        settings = {"limit": 10, "threshold": 0.5, "filter": {}}
        self.observations.update(provenance=provenance, settings=settings)
        report = self.score()
        self.assertEqual(report["provenance"], provenance)
        self.assertEqual(report["settings"], settings)
        self.assertEqual(report["evidence_class"], "supplied_observations_unverified")
        self.assertEqual(report["actual_ranking_status"], "unverified")


if __name__ == "__main__":
    unittest.main()
