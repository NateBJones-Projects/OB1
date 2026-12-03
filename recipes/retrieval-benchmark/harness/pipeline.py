"""The benchmark run: preflight, load, map, search, decide, observations, score."""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from typing import Any, Callable

from .consumer import PROMPT_TEXT, PROMPT_VERSION
from .types import Stop, TransportError

HARNESS_VERSION = "1"


@dataclass
class Options:
    """One run's operator choices (contracts/cli.md, run)."""

    run_dir: Any  # pathlib.Path; must not exist yet
    target: str  # "cloud" | "selfhosted"
    backend_revision: str  # 40 lowercase hex
    embedding_model: str
    consumer_model: str
    consumer_settings: dict
    timeout: float
    folder: Any  # pathlib.Path of the recipe folder (fixtures, score.py, verify_mapping.py)
    python: str  # interpreter for the child processes
    mcp_host: str  # host of the MCP URL, never the key


@dataclass
class Deps:
    """Everything the run reaches outside the process. Tests pass fakes."""

    mcp: Any  # McpClient
    rest: Any  # RestClient
    consumer: Any  # Consumer
    clock: Callable[[], str]  # UTC ISO-8601 timestamp
    run_child: Callable[..., Any]  # subprocess.run-compatible
    err: Any = None  # text stream for the one-line stop message; None prints nothing


def run(options, deps) -> int:
    if options.run_dir.exists():
        if deps.err is not None:
            deps.err.write("run directory %s already exists; choose a new path\n" % options.run_dir)
        return 1
    options.run_dir.mkdir(parents=True)
    meta = {
        "harness_version": HARNESS_VERSION,
        "started_at": deps.clock(),
        "target": options.target,
        "identifier": deps.rest.identifier(),
        "mcp_host": options.mcp_host,
        "backend_revision": options.backend_revision,
        "embedding_model": options.embedding_model,
        "consumer_model": options.consumer_model,
        "consumer_settings": options.consumer_settings,
        "prompt_version": PROMPT_VERSION,
    }
    _write_json(options.run_dir / "run.json", meta)
    try:
        tools = set(_guard("MCP tools/list", deps.mcp.list_tools))
        if not {"capture_thought", "search"} <= tools:
            raise Stop("the MCP server does not list both capture_thought and search")
        _guard("OpenRouter key check", deps.consumer.check_key)
        held = _guard("Supabase count", deps.rest.count)
        if held > 0:
            raise Stop("the brain already holds %d thought(s); the run needs an empty brain" % held)
        loaded = []
        for record in _fixture(options, "corpus.json"):
            outcome = deps.mcp.call_tool("capture_thought", {"content": record["text"]})
            if not outcome.ok:
                raise Stop("capture_thought failed for %s: %s" % (record["id"], outcome.error or outcome.text), True)
            loaded.append({"fixture_id": record["id"], "result_text": outcome.text})
        _write_json(options.run_dir / "load.json", loaded)
        exported = _guard("Supabase export", deps.rest.export, True)
        stored = options.run_dir / "stored-rows.json"
        stored.write_text(json.dumps(exported, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        verified = deps.run_child(
            [options.python, "-I", "-B", str(options.folder / "verify_mapping.py"), str(stored)],
            capture_output=True, text=True,
        )
        if verified.returncode != 0:
            raise Stop("verify_mapping.py failed: %s" % _last_line(verified.stderr), True)
        cases = []
        for question in _fixture(options, "questions.json"):
            request = {"name": "search", "arguments": {"query": question["question"]}}
            outcome = deps.mcp.call_tool("search", request["arguments"])
            case = {"case_id": question["case_id"], "request": request}
            returned = _returned_ids(outcome.text) if outcome.ok else None
            if returned is not None:
                case.update(outcome="ok", response_text=outcome.text, is_error=outcome.is_error,
                            returned_ids=returned)
            else:
                case["outcome"] = "error"
                for name, value in (("response_text", outcome.text), ("is_error", outcome.is_error),
                                    ("error", outcome.error)):
                    if value is not None:
                        case[name] = value
                case["returned_ids"] = []
            cases.append(case)
        capture = {
            "backend_revision": options.backend_revision,
            "settings": {"limit": 10, "threshold": 0.5, "filter": {}},
            "captured_at": deps.clock(),
            "mcp_host": options.mcp_host,
            "verified_map_sha256": _sha256(options.run_dir / "verified-map.json"),
            "cases": cases,
        }
        _write_json(options.run_dir / "capture.json", capture)
        mapping = json.loads((options.run_dir / "verified-map.json").read_text(encoding="utf-8"))
        mapped = {entry["backend_id"] for entry in mapping}
        for case in cases:
            seen = set()
            if len(case["returned_ids"]) > 10:
                raise Stop("case %s returned %d rows, more than the limit of 10" % (case["case_id"], len(case["returned_ids"])), True)
            for backend_id in case["returned_ids"]:
                if backend_id not in mapped:
                    raise Stop("case %s returned %s, which is not in the verified map" % (case["case_id"], backend_id), True)
                if backend_id in seen:
                    raise Stop("case %s returned %s more than once" % (case["case_id"], backend_id), True)
                seen.add(backend_id)
        texts = {row["id"]: row["content"] for row in exported}
        decided = []
        for case, question in zip(cases, _fixture(options, "questions.json")):
            if case["outcome"] != "ok":
                decided.append({"case_id": case["case_id"], "skipped_reason": "search_error"})
                continue
            evidence = [texts[i] for i in case["returned_ids"]]
            reply = deps.consumer.decide(question["question"], evidence)
            entry = {"case_id": case["case_id"], "input": {"question": question["question"], "evidence": evidence}}
            for name, value in (("reply_text", reply.reply_text), ("served_model", reply.served_model),
                                ("provider", reply.provider), ("usage", reply.usage),
                                ("error_message", reply.error_message), ("label", reply.label)):
                if value is not None:
                    entry[name] = value
            decided.append(entry)
        _write_json(options.run_dir / "consumer.json", {
            "consumer": {"provider": "openrouter", "model_requested": options.consumer_model,
                         "settings": options.consumer_settings},
            "prompt_version": PROMPT_VERSION,
            "prompt_sha256": hashlib.sha256(PROMPT_TEXT.encode("utf-8")).hexdigest(),
            "cases": decided,
        })
        for entry in decided:
            if "skipped_reason" not in entry and "label" not in entry:
                raise Stop("case %s: the consumer reply was not an exact label" % entry["case_id"], True)
        fixture_ids = {entry["backend_id"]: entry["fixture_id"] for entry in mapping}
        labels = {entry["case_id"]: entry.get("label") for entry in decided}
        _write_json(options.run_dir / "observations.json", {
            "schema_version": 1,
            "suite_fingerprints": _fixture(options, "contract-observations.json")["suite_fingerprints"],
            "settings": {"limit": 10, "threshold": 0.5, "filter": {}},
            "provenance": {
                "kind": "observed_rankings",
                "backend_revision": options.backend_revision,
                "capture_sha256": _sha256(options.run_dir / "capture.json"),
                "mapping_sha256": _sha256(options.run_dir / "verified-map.json"),
            },
            "cases": [_observed(case, labels, fixture_ids) for case in cases],
        })
        scored = deps.run_child(
            [options.python, "-I", "-B", str(options.folder / "score.py"), "--observations",
             str(options.run_dir / "observations.json")],
            capture_output=True, text=True,
        )
        if scored.returncode != 0:
            raise Stop("score.py rejected the observations: %s" % _last_line(scored.stderr), True)
        (options.run_dir / "report.json").write_text(scored.stdout, encoding="utf-8")
        dimensions = _guard("Supabase embedding read", deps.rest.embedding_dimensions, True)
        meta.update(finished_at=deps.clock(), status="complete", stop_reason=None, embedding_dimensions=dimensions)
        _write_json(options.run_dir / "run.json", meta)
        report = json.loads(scored.stdout)
        (options.run_dir / "provenance.md").write_text(_provenance_md(options, meta, decided, report), encoding="utf-8")
        return 0
    except Stop as stop:
        meta.update(finished_at=deps.clock(), status="stopped", stop_reason=stop.reason)
        _write_json(options.run_dir / "run.json", meta)
        message = " ".join(stop.reason.split())
        if stop.rows_loaded:
            message += "; the benchmark rows remain in the brain, run live_run.py wipe to clear them"
        if deps.err is not None:
            deps.err.write(message + "\n")
    return 1


def _guard(step, call, rows_loaded=False):
    """Run one network step; a transport failure or an unreadable answer becomes a Stop."""
    try:
        return call()
    except Stop as stop:
        if rows_loaded and not stop.rows_loaded:
            raise Stop(stop.reason, True) from None
        raise
    except TransportError as err:
        raise Stop("%s failed: %s" % (step, err), rows_loaded) from None
    except (ValueError, KeyError, TypeError):
        raise Stop("%s returned an answer that could not be read" % step, rows_loaded) from None


_HEADLINE = ("recall_at_5", "recall_at_10", "insufficient_evidence_accuracy", "decision_accuracy")


def headline_lines(report):
    """The headline metrics of a scorer report, one 'name: numerator/denominator' line each."""
    lines = []
    for name in _HEADLINE:
        metric = report["metrics"][name]
        lines.append("%s: %g/%d" % (name, metric["numerator"], metric["denominator"]))
    return lines


def _provenance_md(options, meta, decided, report):
    served = sorted({entry["served_model"] for entry in decided if "served_model" in entry})
    lines = [
        "# Run provenance",
        "",
        "- target: %s (%s)" % (meta["target"], meta["identifier"]),
        "- backend revision: %s" % options.backend_revision,
        "- embedding model: %s (%s dimensions)" % (options.embedding_model, meta["embedding_dimensions"]),
        "- consumer model requested: %s" % options.consumer_model,
        "- consumer model served: %s" % ", ".join(served),
        "- capture.json sha256: %s" % _sha256(options.run_dir / "capture.json"),
        "- verified-map.json sha256: %s" % _sha256(options.run_dir / "verified-map.json"),
        "",
        "## Headline metrics",
        "",
    ]
    lines.extend("- " + line for line in headline_lines(report))
    return "\n".join(lines) + "\n"


def _observed(case, labels, fixture_ids):
    if case["outcome"] != "ok":
        return {"case_id": case["case_id"], "status": "error", "results": [], "reported_outcome": None}
    return {
        "case_id": case["case_id"],
        "status": "ok",
        "results": [{"record_id": fixture_ids[i]} for i in case["returned_ids"]],
        "reported_outcome": labels[case["case_id"]],
    }


def _sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _returned_ids(text):
    """The backend IDs of a search reply, or None when it is not an object with a results list."""
    try:
        results = json.loads(text)["results"]
        return [row["id"] for row in results] if isinstance(results, list) else None
    except (ValueError, KeyError, TypeError):
        return None


def _last_line(text):
    lines = [line for line in text.splitlines() if line.strip()]
    return lines[-1] if lines else "no message"


def _fixture(options, name):
    return json.loads((options.folder / "fixtures" / name).read_text(encoding="utf-8"))


def _write_json(path, value):
    path.write_text(json.dumps(value, indent=2) + "\n", encoding="utf-8")
