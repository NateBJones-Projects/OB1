"""Stream P: harness/pipeline.py, the benchmark run, over the fakes in tests/helpers."""

import hashlib
import builtins
import io
import json
import os
import pathlib
import subprocess
import sys

from harness import pipeline
from harness.types import Response
from harness.consumer import PROMPT_TEXT, Consumer
from harness.mcp import McpClient
from harness.rest import RestClient
from tests.helpers import env, paths
from tests.helpers.fake_brain import FakeBrain
from tests.helpers.fake_openrouter import PROVIDER, SERVED_MODEL, USAGE, FakeOpenRouter
from tests.helpers.fake_transport import FakeTransport, json_response, refuse

CLOCK = "2026-12-03T00:00:00Z"
TIMEOUT = 60.0


class World:
    """One fake world plus the real clients over it, ready for pipeline.run."""

    def __init__(self, tmp_path, brain=None, router=None, folder=None, run_child=None):
        self.transport = FakeTransport()
        self.brain = (brain or FakeBrain()).install(self.transport)
        self.router = (router or FakeOpenRouter()).install(self.transport)
        self.run_dir = tmp_path / "run-1"
        self.out = io.StringIO()
        self.err = io.StringIO()
        self.options = pipeline.Options(
            run_dir=self.run_dir,
            target="cloud",
            backend_revision=env.REVISION,
            embedding_model=env.EMBEDDING_MODEL,
            consumer_model=env.CONSUMER_MODEL,
            consumer_settings={"max_tokens": 32},
            timeout=TIMEOUT,
            folder=folder or paths.FOLDER,
            python=sys.executable,
            mcp_host=env.MCP_HOST,
        )
        self.first_request_run_json = None
        self.deps = pipeline.Deps(
            mcp=McpClient(env.MCP_URL, env.MCP_KEY, self._spy, TIMEOUT),
            rest=RestClient(env.SUPABASE_URL, env.SERVICE_ROLE_KEY, self._spy, TIMEOUT),
            consumer=Consumer(env.OPENROUTER_KEY, env.CONSUMER_MODEL, {"max_tokens": 32}, self._spy, TIMEOUT),
            clock=lambda: CLOCK,
            run_child=run_child or subprocess.run,
        )
        self.deps.err = self.err

    def _spy(self, method, url, headers, body, timeout):
        """The transport the clients use: notes what run.json held at the first request."""
        if not self.transport.requests:
            path = self.run_dir / "run.json"
            self.first_request_run_json = path.read_text(encoding="utf-8") if path.exists() else None
        return self.transport(method, url, headers, body, timeout)

    def override(self, method, url, handler):
        """Answer (method, url prefix) with handler instead of the fake that was installed."""
        self.transport.routes.insert(0, (method, url, handler))

    def run(self):
        return pipeline.run(self.options, self.deps)

    def json(self, name):
        return json.loads((self.run_dir / name).read_text(encoding="utf-8"))


def test_U86_an_existing_run_directory_is_refused_before_any_network_call(tmp_path):
    world = World(tmp_path)
    world.run_dir.mkdir()
    (world.run_dir / "verified-map.json").write_text("[]\n", encoding="utf-8")

    code = world.run()

    assert code == 1
    assert world.transport.requests == []
    assert (world.run_dir / "verified-map.json").read_text(encoding="utf-8") == "[]\n"


def test_U87_run_json_is_written_before_any_network_call(tmp_path):
    world = World(tmp_path)

    world.run()

    assert json.loads(world.first_request_run_json) == {
        "harness_version": "1",
        "started_at": CLOCK,
        "target": "cloud",
        "identifier": env.PROJECT_REF,
        "mcp_host": env.MCP_HOST,
        "backend_revision": env.REVISION,
        "embedding_model": env.EMBEDDING_MODEL,
        "consumer_model": env.CONSUMER_MODEL,
        "consumer_settings": {"max_tokens": 32},
        "prompt_version": "ob1-consumer-v1",
    }


def test_U88_preflight_runs_tools_list_then_the_key_check_then_the_count(tmp_path):
    world = World(tmp_path)

    world.run()

    first_three = [(r.method, r.url.split("?")[0]) for r in world.transport.requests[:3]]
    assert first_three == [
        ("POST", env.MCP_URL),
        ("GET", env.OPENROUTER_BASE + "/key"),
        ("HEAD", env.SUPABASE_URL + "/rest/v1/thoughts"),
    ]
    assert json.loads(world.transport.requests[0].body)["method"] == "tools/list"


def test_U89_a_missing_required_tool_stops_with_no_capture_thought_sent(tmp_path):
    for missing in ("capture_thought", "search"):
        folder = tmp_path / missing
        folder.mkdir()
        tools = [name for name in ("search", "fetch", "capture_thought", "list_thoughts") if name != missing]
        world = World(folder, brain=FakeBrain(tools=tools))

        code = world.run()

        assert code == 1
        assert [r.method for r in world.transport.requests] == ["POST"], missing
        assert json.loads(world.transport.requests[0].body)["method"] == "tools/list"


def test_U90_a_failing_openrouter_key_check_stops_before_the_count(tmp_path):
    world = World(tmp_path, router=FakeOpenRouter(key_status=402))

    code = world.run()

    assert code == 1
    assert [r.method for r in world.transport.requests] == ["POST", "GET"]


def test_U92_a_preflight_stop_leaves_run_json_stopped_with_the_reason(tmp_path):
    world = World(tmp_path, router=FakeOpenRouter(key_status=402))

    world.run()

    started = json.loads(world.first_request_run_json)
    assert world.json("run.json") == {
        **started,
        "finished_at": CLOCK,
        "status": "stopped",
        "stop_reason": "OpenRouter key check answered 402",
    }


def test_U137_a_failed_preflight_call_stops_cleanly_with_no_capture_thought_sent(tmp_path):
    bad_gateway = lambda request: Response(502, {"content-type": "text/plain"}, b"Bad Gateway")
    unavailable = lambda request: Response(503, {}, b"")
    cases = {
        "mcp transport": ("POST", env.MCP_URL, refuse),
        "mcp http": ("POST", env.MCP_URL, bad_gateway),
        "key check transport": ("GET", env.OPENROUTER_BASE + "/key", refuse),
        "count transport": ("HEAD", env.SUPABASE_URL + "/rest/v1/thoughts", refuse),
        "count http": ("HEAD", env.SUPABASE_URL + "/rest/v1/thoughts", unavailable),
    }
    for name, (method, url, handler) in cases.items():
        folder = tmp_path / name.replace(" ", "-")
        folder.mkdir()
        world = World(folder)
        world.override(method, url, handler)

        code = world.run()

        assert code == 1, name
        assert world.json("run.json")["status"] == "stopped", name
        sent = [r.json().get("params", {}).get("name") for r in world.transport.sent("POST", env.MCP_URL)]
        assert "capture_thought" not in sent, name


def captured_texts(world):
    return [
        r.json()["params"]["arguments"]["content"]
        for r in world.transport.sent("POST", env.MCP_URL)
        if r.json().get("method") == "tools/call" and r.json()["params"]["name"] == "capture_thought"
    ]


def test_U93_loading_sends_the_19_corpus_texts_in_order_unchanged(tmp_path):
    world = World(tmp_path)

    world.run()

    assert captured_texts(world) == [record["text"] for record in paths.corpus()]


def test_U91_a_brain_that_already_holds_rows_stops_with_no_capture_thought_sent(tmp_path):
    brain = FakeBrain()
    brain.add_rows(3)
    world = World(tmp_path, brain=brain)

    code = world.run()

    assert code == 1
    assert captured_texts(world) == []
    assert len(world.brain.rows) == 3
    assert "3" in world.json("run.json")["stop_reason"]


def test_U94_a_failed_capture_stops_the_load_at_that_record(tmp_path):
    corpus = paths.corpus()
    world = World(tmp_path, brain=FakeBrain(capture_failures={corpus[5]["text"]}))

    code = world.run()

    assert code == 1
    assert captured_texts(world) == [record["text"] for record in corpus[:6]]
    run_json = world.json("run.json")
    assert run_json["status"] == "stopped"
    assert corpus[5]["id"] in run_json["stop_reason"]


def test_U95_stored_rows_holds_the_rest_export_as_utf8_json_unchanged(tmp_path):
    world = World(tmp_path, brain=FakeBrain(store_transform=lambda text: text + " caf\u00e9 \u2014 \"quoted\""))

    world.run()

    raw = (world.run_dir / "stored-rows.json").read_bytes()
    expected = [{"id": row["id"], "content": row["content"]} for row in world.brain.rows]
    assert len(expected) == 19
    assert json.loads(raw.decode("utf-8")) == expected


class ChildRecorder:
    """A run_child that records each command and runs it for real."""

    def __init__(self):
        self.commands = []
        self.stdouts = []

    def __call__(self, args, **kwargs):
        self.commands.append(list(args))
        done = subprocess.run(args, **kwargs)
        self.stdouts.append(done.stdout)
        return done


def test_U96_verify_mapping_runs_as_an_isolated_child_of_the_harness_interpreter(tmp_path):
    recorder = ChildRecorder()
    world = World(tmp_path, run_child=recorder)

    world.run()

    assert recorder.commands[0] == [
        sys.executable, "-I", "-B", str(paths.VERIFY_MAPPING), str(world.run_dir / "stored-rows.json"),
    ]


def test_U97_a_failing_verify_mapping_stops_the_run_with_its_message(tmp_path):
    first = paths.corpus()[0]["text"]
    world = World(tmp_path, brain=FakeBrain(store_transform=lambda text: text[:-1] if text == first else text))

    code = world.run()

    assert code == 1
    run_json = world.json("run.json")
    assert run_json["status"] == "stopped"
    assert "IDs and exact stored texts must map one-to-one for all 19 fixtures." in run_json["stop_reason"]
    assert not (world.run_dir / "verified-map.json").exists()
    assert world.transport.sent("POST", env.MCP_URL)[-1].json()["params"]["name"] == "capture_thought"


def test_U98_verified_map_holds_exactly_the_bytes_the_child_wrote(tmp_path):
    written = []

    def reformatting_child(args, **kwargs):
        done = subprocess.run(args, **kwargs)
        path = pathlib.Path(args[-1]).with_name("verified-map.json")
        compact = json.dumps(json.loads(path.read_text(encoding="utf-8")), separators=(",", ":")).encode("utf-8")
        path.write_bytes(compact)
        written.append(compact)
        return done

    world = World(tmp_path, run_child=reformatting_child)

    world.run()

    assert len(written) >= 1
    assert (world.run_dir / "verified-map.json").read_bytes() == written[0]


def search_calls(world):
    return [
        r.json()["params"]
        for r in world.transport.sent("POST", env.MCP_URL)
        if r.json().get("method") == "tools/call" and r.json()["params"]["name"] == "search"
    ]


def test_U100_the_ten_searches_follow_the_questions_order_with_only_the_query(tmp_path):
    world = World(tmp_path)

    world.run()

    assert search_calls(world) == [
        {"name": "search", "arguments": {"query": q["question"]}} for q in paths.questions()
    ]


def default_ids(world, case_id):
    """The backend IDs the fake brain returns by default for a case (Danny's contract rankings)."""
    ranking = paths.contract_cases()[case_id]["results"]
    return [world.brain.backend_id_for_fixture(r["record_id"]) for r in ranking]


def test_U101_capture_json_holds_the_run_fields_and_each_raw_case(tmp_path):
    world = World(tmp_path)

    world.run()

    capture = world.json("capture.json")
    cases = capture.pop("cases")
    assert capture == {
        "backend_revision": env.REVISION,
        "settings": {"limit": 10, "threshold": 0.5, "filter": {}},
        "captured_at": CLOCK,
        "mcp_host": env.MCP_HOST,
        "verified_map_sha256": hashlib.sha256((world.run_dir / "verified-map.json").read_bytes()).hexdigest(),
    }
    assert [c["case_id"] for c in cases] == [q["case_id"] for q in paths.questions()]
    for case, question in zip(cases, paths.questions()):
        ids = default_ids(world, question["case_id"])
        assert sorted(case) == ["case_id", "is_error", "outcome", "request", "response_text", "returned_ids"]
        assert case["request"] == {"name": "search", "arguments": {"query": question["question"]}}
        assert case["outcome"] == "ok" and case["is_error"] is False
        assert case["returned_ids"] == ids
        assert [r["id"] for r in json.loads(case["response_text"])["results"]] == ids


def capture_case(world, case_id):
    return next(c for c in world.json("capture.json")["cases"] if c["case_id"] == case_id)


def question_text(case_id):
    return next(q["question"] for q in paths.questions() if q["case_id"] == case_id)


def test_U102_a_failed_search_is_recorded_as_an_error_and_gets_no_consumer_call(tmp_path):
    failing = question_text("c-exact")
    world = World(tmp_path, brain=FakeBrain(search_failures={failing: "isError"}))

    world.run()

    assert capture_case(world, "c-exact") == {
        "case_id": "c-exact",
        "request": {"name": "search", "arguments": {"query": failing}},
        "outcome": "error",
        "response_text": "Search error: match failed",
        "is_error": True,
        "returned_ids": [],
    }
    asked = [json.loads(call["messages"][-1]["content"])["question"] for call in world.router.calls]
    assert failing not in asked


def test_U103_the_cases_after_a_failed_one_still_run(tmp_path):
    first = paths.questions()[0]
    for kind in ("isError", "jsonrpc", "http", "transport"):
        folder = tmp_path / kind
        folder.mkdir()
        world = World(folder, brain=FakeBrain(search_failures={first["question"]: kind}))

        world.run()

        assert len(search_calls(world)) == 10, kind
        cases = world.json("capture.json")["cases"]
        assert [c["outcome"] for c in cases] == ["error"] + ["ok"] * 9, kind
        assert capture_case(world, first["case_id"])["returned_ids"] == [], kind


def test_U104_an_empty_results_case_is_ok_with_no_returned_ids(tmp_path):
    empty = question_text("c-missing")
    world = World(tmp_path, brain=FakeBrain(search_results={empty: []}))

    world.run()

    case = capture_case(world, "c-missing")
    assert case["outcome"] == "ok"
    assert case["returned_ids"] == []
    assert json.loads(case["response_text"]) == {"results": []}


def consumer_inputs(world):
    return [json.loads(call["messages"][-1]["content"]) for call in world.router.calls]


def test_U106_the_consumer_input_holds_only_the_question_and_evidence_texts(tmp_path):
    world = World(tmp_path)

    world.run()

    inputs = consumer_inputs(world)
    assert len(inputs) == 10
    fixture_ids = [record["id"] for record in paths.corpus()]
    backend_ids = [row["id"] for row in world.brain.rows]
    for given, raw in zip(inputs, world.router.calls):
        assert sorted(given) == ["evidence", "question"]
        assert all(isinstance(text, str) for text in given["evidence"])
        content = raw["messages"][-1]["content"]
        assert "brain.test/thought" not in content
        assert not [i for i in fixture_ids + backend_ids if i in content]


def test_U136_a_search_text_without_a_results_list_is_an_error_case_with_the_raw_text_kept(tmp_path):
    target = question_text("c-exact")
    for text in ("not json at all", "[]", '{"results": "none"}', '{"hits": []}'):
        folder = tmp_path / str(abs(hash(text)))
        folder.mkdir()
        world = World(folder)
        brain_handler = world.brain._mcp

        def odd_search(request, brain_handler=brain_handler, text=text):
            message = request.json()
            if message.get("method") == "tools/call" and message["params"]["arguments"].get("query") == target:
                result = {"content": [{"type": "text", "text": text}]}
                return json_response({"jsonrpc": "2.0", "id": message["id"], "result": result})
            return brain_handler(request)

        world.override("POST", env.MCP_URL, odd_search)

        world.run()

        case = capture_case(world, "c-exact")
        assert case["outcome"] == "error", text
        assert case["response_text"] == text, text
        assert case["returned_ids"] == [], text
        assert target not in [i["question"] for i in consumer_inputs(world)], text


def fixture_text(fixture_id):
    return next(r["text"] for r in paths.corpus() if r["id"] == fixture_id)


def test_U107_the_evidence_is_the_stored_texts_of_the_returned_ids_in_returned_order(tmp_path):
    world = World(tmp_path)

    world.run()

    by_question = {i["question"]: i["evidence"] for i in consumer_inputs(world)}
    for question in paths.questions():
        ranking = paths.contract_cases()[question["case_id"]]["results"]
        assert by_question[question["question"]] == [fixture_text(r["record_id"]) for r in ranking], question["case_id"]


UNKNOWN_ID = "00000000-0000-4000-8000-00000000dead"


def assert_stopped_before_observations(world, code, mentions):
    assert code == 1
    assert not (world.run_dir / "observations.json").exists()
    assert (world.run_dir / "capture.json").exists()
    run_json = world.json("run.json")
    assert run_json["status"] == "stopped"
    for text in mentions:
        assert text in run_json["stop_reason"]


def test_U109_an_unknown_returned_id_stops_before_observations(tmp_path):
    world = World(tmp_path, brain=FakeBrain(search_results={question_text("c-exact"): [UNKNOWN_ID]}))

    code = world.run()

    assert_stopped_before_observations(world, code, ["c-exact", UNKNOWN_ID])


def test_U110_a_repeated_returned_id_within_a_case_stops_before_observations(tmp_path):
    world = World(tmp_path, brain=FakeBrain(search_results={question_text("c-exact"): ["r-weather", "r-weather"]}))

    code = world.run()

    assert_stopped_before_observations(world, code, ["c-exact", world.brain.backend_id_for_fixture("r-weather"), "more than once"])


def test_U111_a_case_with_ten_returned_rows_is_accepted(tmp_path):
    ten = [record["id"] for record in paths.corpus()[:10]]
    target = question_text("c-exact")
    world = World(tmp_path, brain=FakeBrain(search_results={target: ten}))

    world.run()

    asked = next(i for i in consumer_inputs(world) if i["question"] == target)
    assert asked["evidence"] == [record["text"] for record in paths.corpus()[:10]]


def test_U112_a_case_with_eleven_returned_rows_stops_before_observations(tmp_path):
    eleven = [record["id"] for record in paths.corpus()[:11]]
    world = World(tmp_path, brain=FakeBrain(search_results={question_text("c-exact"): eleven}))

    code = world.run()

    assert_stopped_before_observations(world, code, ["c-exact", "11"])


def test_U114_a_label_that_is_not_exact_stops_before_observations_and_keeps_the_reply(tmp_path):
    target = question_text("c-paraphrase")
    world = World(tmp_path, router=FakeOpenRouter(replies={target: "Supported."}))

    code = world.run()

    assert_stopped_before_observations(world, code, ["c-paraphrase"])
    kept = next(c for c in world.json("consumer.json")["cases"] if c["case_id"] == "c-paraphrase")
    assert kept["reply_text"] == "Supported."
    assert kept.get("label") is None


def test_U116_consumer_json_holds_the_consumer_prompt_and_each_case_record(tmp_path):
    skipped = question_text("c-exact")
    refused = question_text("c-paraphrase")
    world = World(tmp_path,
                  brain=FakeBrain(search_failures={skipped: "isError"}),
                  router=FakeOpenRouter(errors={refused: (500, {"error": {"message": "upstream exploded"}})}))

    world.run()

    record = world.json("consumer.json")
    cases = record.pop("cases")
    assert record == {
        "consumer": {"provider": "openrouter", "model_requested": env.CONSUMER_MODEL,
                     "settings": {"max_tokens": 32}},
        "prompt_version": "ob1-consumer-v1",
        "prompt_sha256": hashlib.sha256(PROMPT_TEXT.encode("utf-8")).hexdigest(),
    }
    expected = []
    for q in paths.questions():
        ranking = paths.contract_cases()[q["case_id"]]["results"]
        if q["case_id"] == "c-exact":
            expected.append({"case_id": "c-exact", "skipped_reason": "search_error"})
            continue
        entry = {"case_id": q["case_id"],
                 "input": {"question": q["question"], "evidence": [fixture_text(r["record_id"]) for r in ranking]}}
        if q["case_id"] == "c-paraphrase":
            entry["error_message"] = "upstream exploded"
        else:
            label = world.router.replies[q["question"]]
            entry.update(reply_text=label, served_model=SERVED_MODEL, provider=PROVIDER, usage=USAGE, label=label)
        expected.append(entry)
    assert cases == expected


def test_U117_observations_carry_the_schema_fingerprints_settings_and_one_entry_per_case(tmp_path):
    world = World(tmp_path)

    world.run()

    observations = world.json("observations.json")
    contract = paths.load("contract-observations.json")
    assert observations["schema_version"] == 1
    assert observations["suite_fingerprints"] == contract["suite_fingerprints"]
    assert observations["settings"] == {"limit": 10, "threshold": 0.5, "filter": {}}
    assert [c["case_id"] for c in observations["cases"]] == [q["case_id"] for q in paths.questions()]


def test_U115_consumer_json_is_complete_on_disk_before_observations_is_written(tmp_path, monkeypatch):
    world = World(tmp_path)
    seen = []
    real_write_text = pathlib.Path.write_text

    def watching_write_text(self, data, *args, **kwargs):
        if self.name == "observations.json":
            consumer = self.with_name("consumer.json")
            seen.append(len(json.loads(consumer.read_text(encoding="utf-8"))["cases"]) if consumer.exists() else None)
        return real_write_text(self, data, *args, **kwargs)

    monkeypatch.setattr(pathlib.Path, "write_text", watching_write_text)

    world.run()

    assert seen == [10]


def sha256_of(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def test_U118_provenance_is_observed_rankings_with_the_revision_and_exact_byte_digests(tmp_path):
    world = World(tmp_path)

    world.run()

    assert world.json("observations.json")["provenance"] == {
        "kind": "observed_rankings",
        "backend_revision": env.REVISION,
        "capture_sha256": sha256_of(world.run_dir / "capture.json"),
        "mapping_sha256": sha256_of(world.run_dir / "verified-map.json"),
    }


def test_U119_ok_cases_list_fixture_ids_without_scores_and_error_cases_are_empty(tmp_path):
    world = World(tmp_path, brain=FakeBrain(search_failures={question_text("c-exact"): "isError"}))

    world.run()

    contract = paths.contract_cases()
    error_case = {"case_id": "c-exact", "status": "error", "results": [], "reported_outcome": None}
    expected = [
        error_case if q["case_id"] == "c-exact" else contract[q["case_id"]] for q in paths.questions()
    ]
    assert world.json("observations.json")["cases"] == expected


def test_U108_both_rows_of_the_delivery_pair_keep_their_ranked_slots(tmp_path):
    ranking = ["r-delivery-b", "r-filler-a", "r-delivery-a"]
    world = World(tmp_path, brain=FakeBrain(search_results={question_text("c-paraphrase"): ranking}))

    world.run()

    case = next(c for c in world.json("observations.json")["cases"] if c["case_id"] == "c-paraphrase")
    assert [r["record_id"] for r in case["results"]] == ranking
    asked = next(i for i in consumer_inputs(world) if i["question"] == question_text("c-paraphrase"))
    assert asked["evidence"] == [fixture_text(i) for i in ranking]


def test_U120_score_runs_as_an_isolated_child_and_its_stdout_becomes_report_json(tmp_path):
    recorder = ChildRecorder()
    world = World(tmp_path, run_child=recorder)

    world.run()

    assert recorder.commands[1] == [
        sys.executable, "-I", "-B", str(paths.SCORE), "--observations", str(world.run_dir / "observations.json"),
    ]
    assert (world.run_dir / "report.json").read_text(encoding="utf-8") == recorder.stdouts[1]
    assert world.json("report.json")["provenance"]["kind"] == "observed_rankings"


def test_U121_a_scorer_rejection_stops_the_run_and_writes_no_report(tmp_path):
    def rejecting_scorer(args, **kwargs):
        if pathlib.Path(args[3]).name == "score.py":
            return subprocess.CompletedProcess(args, 1, "", "Observation version or fixture fingerprints differ from v1.\n")
        return subprocess.run(args, **kwargs)

    world = World(tmp_path, run_child=rejecting_scorer)

    code = world.run()

    assert code == 1
    run_json = world.json("run.json")
    assert run_json["status"] == "stopped"
    assert "Observation version or fixture fingerprints differ from v1." in run_json["stop_reason"]
    assert not (world.run_dir / "report.json").exists()


def test_U122_run_json_is_rewritten_once_at_the_end_as_complete_with_the_measured_dimensions(tmp_path, monkeypatch):
    world = World(tmp_path, brain=FakeBrain(dimensions=384))
    writes = []
    real_write_text = pathlib.Path.write_text

    def counting_write_text(self, data, *args, **kwargs):
        if self.name == "run.json":
            writes.append(json.loads(data))
        return real_write_text(self, data, *args, **kwargs)

    monkeypatch.setattr(pathlib.Path, "write_text", counting_write_text)

    code = world.run()

    assert code == 0
    assert len(writes) == 2
    assert world.json("run.json") == {
        **writes[0],
        "finished_at": CLOCK,
        "status": "complete",
        "stop_reason": None,
        "embedding_dimensions": 384,
    }


def test_U123_provenance_md_names_the_backend_models_digests_and_headline_metrics(tmp_path):
    world = World(tmp_path, brain=FakeBrain(dimensions=384))

    world.run()

    text = (world.run_dir / "provenance.md").read_text(encoding="utf-8")
    lines = text.splitlines()
    expected = [
        "- target: cloud (%s)" % env.PROJECT_REF,
        "- backend revision: %s" % env.REVISION,
        "- embedding model: %s (384 dimensions)" % env.EMBEDDING_MODEL,
        "- consumer model requested: %s" % env.CONSUMER_MODEL,
        "- consumer model served: %s" % SERVED_MODEL,
        "- capture.json sha256: %s" % sha256_of(world.run_dir / "capture.json"),
        "- verified-map.json sha256: %s" % sha256_of(world.run_dir / "verified-map.json"),
        "- recall_at_5: 5.5/7",
        "- recall_at_10: 7/7",
        "- insufficient_evidence_accuracy: 2/3",
        "- decision_accuracy: 9/10",
    ]
    for line in expected:
        assert line in lines, line


def test_U105_a_run_completes_without_the_harness_ever_opening_judgments(tmp_path, monkeypatch):
    refused = []

    def guarded(real):
        def opener(file, *args, **kwargs):
            if not isinstance(file, int) and os.path.basename(os.fspath(file)) == "judgments.json":
                refused.append(file)
                raise PermissionError("judgments.json is unreadable in this process")
            return real(file, *args, **kwargs)
        return opener

    for owner, name in ((builtins, "open"), (io, "open"), (os, "open")):
        monkeypatch.setattr(owner, name, guarded(getattr(owner, name)))
    world = World(tmp_path)

    code = world.run()

    assert code == 0
    assert refused == []


def stops_after_loading(tmp_path):
    """One configured World per stop condition that can happen once rows may be in the brain."""
    corpus = paths.corpus()
    first = corpus[0]["text"]
    exact = question_text("c-exact")

    def rejecting_scorer(args, **kwargs):
        if pathlib.Path(args[3]).name == "score.py":
            return subprocess.CompletedProcess(args, 1, "", "Observation version or fixture fingerprints differ from v1.\n")
        return subprocess.run(args, **kwargs)

    setups = {
        "capture fails": dict(brain=FakeBrain(capture_failures={corpus[5]["text"]})),
        "verify fails": dict(brain=FakeBrain(store_transform=lambda t: t[:-1] if t == first else t)),
        "unknown id": dict(brain=FakeBrain(search_results={exact: [UNKNOWN_ID]})),
        "repeated id": dict(brain=FakeBrain(search_results={exact: ["r-weather", "r-weather"]})),
        "eleven rows": dict(brain=FakeBrain(search_results={exact: [r["id"] for r in corpus[:11]]})),
        "label not exact": dict(router=FakeOpenRouter(replies={exact: "Supported."})),
        "scorer rejects": dict(run_child=rejecting_scorer),
    }
    for name, setup in setups.items():
        folder = tmp_path / name.replace(" ", "-")
        folder.mkdir()
        yield name, World(folder, **setup)


def test_U124_no_stop_after_loading_sends_a_rest_delete(tmp_path):
    for name, world in stops_after_loading(tmp_path):
        code = world.run()

        assert code == 1, name
        assert world.json("run.json")["status"] == "stopped", name
        assert len(world.brain.rows) > 0, name
        assert world.transport.sent("DELETE") == [], name


def test_U125_every_stop_after_loading_says_the_rows_remain_and_names_wipe(tmp_path):
    for name, world in stops_after_loading(tmp_path):
        world.run()

        lines = world.err.getvalue().splitlines()
        assert len(lines) == 1, name
        assert "remain" in lines[0] and "wipe" in lines[0], name


def test_U138_a_rest_or_transport_failure_after_loading_stops_and_says_the_rows_remain(tmp_path):
    rest_url = env.SUPABASE_URL + "/rest/v1/thoughts"
    server_error = lambda request: Response(500, {}, b'{"message": "boom"}')
    for select in ("id,content", "embedding"):
        for label, handler in (("http", server_error), ("transport", refuse)):
            name = "%s-%s" % (select.split(",")[0], label)
            folder = tmp_path / name
            folder.mkdir()
            world = World(folder)
            brain_handler = world.brain._rest

            def failing(request, select=select, handler=handler, brain_handler=brain_handler):
                if dict(request.query).get("select") == select:
                    return handler(request)
                return brain_handler(request)

            world.override("GET", rest_url, failing)

            code = world.run()

            assert code == 1, name
            assert world.json("run.json")["status"] == "stopped", name
            lines = world.err.getvalue().splitlines()
            assert len(lines) == 1 and "remain" in lines[0] and "wipe" in lines[0], name
            assert world.transport.sent("DELETE") == [], name


def test_U144_refusing_an_existing_run_directory_gives_one_line_on_stderr(tmp_path):
    world = World(tmp_path)
    world.run_dir.mkdir()

    world.run()

    lines = world.err.getvalue().splitlines()
    assert len(lines) == 1 and str(world.run_dir) in lines[0]


def test_U143_load_json_records_each_capture_result_in_corpus_order(tmp_path):
    world = World(tmp_path)

    world.run()

    assert world.json("load.json") == [
        {"fixture_id": record["id"], "result_text": "Captured as thought"} for record in paths.corpus()
    ]
