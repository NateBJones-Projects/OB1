"""Acceptance: User Story 2 through the real entry point, live_run.main, against fakes.

Outer loop first (tasks T009): every test here starts as a skipped todo and its
red is recorded with RUN_TODO=1. Stream P removes each skip in the commit that
makes the test green (T031). The real verify_mapping.py and score.py run as
child processes; MCP, REST and OpenRouter are the fakes in tests/helpers.
"""

import hashlib
import io
import json
import os
import subprocess
import sys

import pytest

import live_run
from tests.helpers import env, paths
from tests.helpers.fake_brain import FakeBrain
from tests.helpers.fake_openrouter import FakeOpenRouter
from tests.helpers.fake_transport import FakeTransport

todo = pytest.mark.skipif(not os.environ.get("RUN_TODO"), reason="todo")

CLOCK = "2026-12-03T00:00:00Z"
RUN_FILES = (
    "run.json", "load.json", "stored-rows.json", "verified-map.json", "capture.json",
    "consumer.json", "observations.json", "report.json", "provenance.md",
)


class Harness:
    """One fake world (brain, OpenRouter, transport) and helpers to drive live_run.main."""

    def __init__(self, tmp_path, brain=None, router=None):
        self.tmp_path = tmp_path
        self.transport = FakeTransport()
        self.brain = (brain or FakeBrain()).install(self.transport)
        self.router = (router or FakeOpenRouter()).install(self.transport)
        self.run_dir = tmp_path / "run-1"
        self.out = io.StringIO()
        self.err = io.StringIO()

    def main(self, argv, read_line=None):
        self.out = io.StringIO()
        self.err = io.StringIO()
        return live_run.main(
            argv,
            environ=env.environ(),
            transport=self.transport,
            read_line=read_line or (lambda: pytest.fail("unexpected prompt")),
            out=self.out,
            err=self.err,
            clock=lambda: CLOCK,
        )

    def run(self, run_dir=None):
        return self.main([
            "run",
            "--run-dir", str(run_dir or self.run_dir),
            "--target", "cloud",
            "--backend-revision", env.REVISION,
            "--embedding-model", env.EMBEDDING_MODEL,
            "--consumer-model", env.CONSUMER_MODEL,
        ])

    def file(self, name):
        return self.run_dir / name

    def json(self, name):
        return json.loads(self.file(name).read_text(encoding="utf-8"))

    def mcp_calls(self, tool):
        calls = []
        for request in self.transport.sent("POST", env.MCP_URL):
            message = request.json()
            if message.get("method") == "tools/call" and message["params"]["name"] == tool:
                calls.append(message["params"])
        return calls

    def deletes(self):
        return self.transport.sent("DELETE")

    def chat_questions(self):
        return [json.loads(call["messages"][-1]["content"])["question"] for call in self.router.calls]


def question(case_id):
    return next(q["question"] for q in paths.questions() if q["case_id"] == case_id)


def observation(observations, case_id):
    return next(c for c in observations["cases"] if c["case_id"] == case_id)


def score(observations_path):
    """Run Danny's real scorer on an observations file."""
    return subprocess.run(
        [sys.executable, "-I", "-B", str(paths.SCORE), "--observations", str(observations_path)],
        capture_output=True, text=True,
    )


def sha256_file(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


@pytest.fixture
def world(tmp_path):
    return Harness(tmp_path)


@todo
def test_A4_one_run_takes_an_empty_brain_to_scorable_observations(world):
    code = world.run()

    assert code == 0, world.err.getvalue()
    assert sorted(row["content"] for row in world.brain.rows) == sorted(r["text"] for r in paths.corpus())
    assert len(world.json("verified-map.json")) == 19
    searches = world.mcp_calls("search")
    assert [s["arguments"] for s in searches] == [{"query": q["question"]} for q in paths.questions()]
    scored = score(world.file("observations.json"))
    assert scored.returncode == 0, scored.stderr
    assert json.loads(scored.stdout)["provenance"]["kind"] == "observed_rankings"


@todo
def test_A5_a_brain_that_already_holds_rows_is_refused_before_writing(tmp_path):
    brain = FakeBrain()
    brain.add_rows(3)
    world = Harness(tmp_path, brain=brain)

    code = world.run()

    assert code == 1
    assert world.mcp_calls("capture_thought") == []
    assert len(world.brain.rows) == 3
    message = world.err.getvalue().strip()
    assert len(message.splitlines()) == 1
    assert "3" in message


@todo
def test_A6_a_failed_search_is_an_error_case_and_the_rest_still_run(tmp_path):
    failing = question("c-exact")
    brain = FakeBrain(search_failures={failing: "isError"})
    world = Harness(tmp_path, brain=brain)

    code = world.run()

    assert code == 0, world.err.getvalue()
    observations = world.json("observations.json")
    assert observation(observations, "c-exact") == {
        "case_id": "c-exact", "status": "error", "results": [], "reported_outcome": None,
    }
    captured = next(c for c in world.json("capture.json")["cases"] if c["case_id"] == "c-exact")
    assert "Search error: match failed" in json.dumps(captured)
    assert failing not in world.chat_questions()
    others = [c for c in observations["cases"] if c["case_id"] != "c-exact"]
    assert len(others) == 9 and all(c["status"] == "ok" for c in others)


@todo
def test_A7_an_empty_search_is_ok_and_the_consumer_is_still_asked(tmp_path):
    empty = question("c-missing")
    brain = FakeBrain(search_results={empty: []})
    world = Harness(tmp_path, brain=brain)

    code = world.run()

    assert code == 0, world.err.getvalue()
    case = observation(world.json("observations.json"), "c-missing")
    assert case["status"] == "ok"
    assert case["results"] == []
    asked = [json.loads(c["messages"][-1]["content"]) for c in world.router.calls]
    assert {"question": empty, "evidence": []} in asked
    assert case["reported_outcome"] == world.router.replies[empty]


def assert_stopped_before_observations(world, code):
    assert code == 1
    assert not world.file("observations.json").exists()
    assert world.file("capture.json").exists()


@todo
def test_A8_an_unknown_result_id_stops_before_observations(tmp_path):
    brain = FakeBrain(search_results={question("c-exact"): ["00000000-0000-4000-8000-00000000dead"]})
    world = Harness(tmp_path, brain=brain)

    assert_stopped_before_observations(world, world.run())


@todo
def test_A9_a_repeated_result_id_stops_before_observations(tmp_path):
    brain = FakeBrain(search_results={question("c-exact"): ["r-weather", "r-weather"]})
    world = Harness(tmp_path, brain=brain)

    assert_stopped_before_observations(world, world.run())


@todo
def test_A10_eleven_result_rows_stop_before_observations(tmp_path):
    eleven = [r["id"] for r in paths.corpus()[:11]]
    brain = FakeBrain(search_results={question("c-exact"): eleven})
    world = Harness(tmp_path, brain=brain)

    assert_stopped_before_observations(world, world.run())


@todo
def test_A11_a_label_that_is_not_exact_stops_and_keeps_the_reply(tmp_path):
    router = FakeOpenRouter(replies={question("c-paraphrase"): "Supported."})
    world = Harness(tmp_path, router=router)

    code = world.run()

    assert code == 1
    assert not world.file("observations.json").exists()
    replies = [c.get("reply_text") for c in world.json("consumer.json")["cases"]]
    assert "Supported." in replies


@todo
def test_A12_a_completed_run_directory_holds_every_artifact_with_matching_digests(world):
    code = world.run()

    assert code == 0, world.err.getvalue()
    assert sorted(p.name for p in world.run_dir.iterdir()) == sorted(RUN_FILES)
    provenance = world.json("observations.json")["provenance"]
    assert provenance == {
        "kind": "observed_rankings",
        "backend_revision": env.REVISION,
        "capture_sha256": sha256_file(world.file("capture.json")),
        "mapping_sha256": sha256_file(world.file("verified-map.json")),
    }


@todo
def test_A13_cleanup_deletes_exactly_the_mapped_rows(world):
    assert world.run() == 0, world.err.getvalue()
    mapped = {row["backend_id"] for row in world.json("verified-map.json")}
    before = len(world.deletes())

    code = world.main(["cleanup", "--run-dir", str(world.run_dir)])

    assert code == 0, world.err.getvalue()
    sent = world.deletes()[before:]
    assert len(sent) == 1
    (name, condition), = sent[0].query
    assert name == "id" and condition.startswith("in.(") and condition.endswith(")")
    assert set(condition[4:-1].split(",")) == mapped
    assert world.brain.rows == []


@todo
def test_A14_wipe_deletes_only_after_the_exact_identifier_is_typed(tmp_path):
    brain = FakeBrain()
    brain.add_rows(5)
    world = Harness(tmp_path, brain=brain)

    wrong = world.main(["wipe"], read_line=lambda: "not-the-ref\n")
    assert wrong == 1
    assert len(world.brain.rows) == 5

    right = world.main(["wipe"], read_line=lambda: env.PROJECT_REF + "\n")
    assert right == 0, world.err.getvalue()
    assert world.brain.rows == []

    assert world.run() == 0, world.err.getvalue()


def drop_last_character_of_first_text():
    first = paths.corpus()[0]["text"]
    return lambda text: text[:-1] if text == first else text


@todo
def test_A15_a_failed_text_join_stops_with_all_rows_left_and_names_wipe(tmp_path):
    brain = FakeBrain(store_transform=drop_last_character_of_first_text())
    world = Harness(tmp_path, brain=brain)

    code = world.run()

    assert code == 1
    assert len(world.brain.rows) == 19
    assert world.deletes() == []
    assert "wipe" in world.err.getvalue()
    assert not world.file("observations.json").exists()


def credential_hits(text):
    return [value for value in env.CREDENTIAL_VALUES if value in text]


@todo
def test_A16_no_credential_reaches_any_artifact_or_output(tmp_path):
    (tmp_path / "complete").mkdir()
    (tmp_path / "stopped").mkdir()
    complete = Harness(tmp_path / "complete")
    assert complete.run() == 0, complete.err.getvalue()
    stopped = Harness(tmp_path / "stopped", brain=FakeBrain(store_transform=drop_last_character_of_first_text()))
    assert stopped.run() == 1

    for world in (complete, stopped):
        for path in world.run_dir.rglob("*"):
            if path.is_file():
                assert credential_hits(path.read_text(encoding="utf-8", errors="replace")) == [], path.name
        assert credential_hits(world.out.getvalue() + world.err.getvalue()) == []
        code = world.main(["scan", "--run-dir", str(world.run_dir)])
        assert code == 0, world.out.getvalue() + world.err.getvalue()
