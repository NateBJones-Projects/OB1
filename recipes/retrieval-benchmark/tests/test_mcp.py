"""McpClient over the fake transport and fake brain."""

import json

import pytest

from harness.mcp import McpClient
from harness.types import Response, Stop, ToolOutcome, TransportError
from tests.helpers import env
from tests.helpers.fake_brain import FakeBrain
from tests.helpers.fake_transport import FakeTransport, json_response


def make(brain=None, key=env.MCP_KEY, timeout=7):
    brain = brain or FakeBrain()
    transport = FakeTransport()
    brain.install(transport)
    return McpClient(env.MCP_URL, key, transport, timeout), transport, brain


def test_U21_each_call_is_one_json_rpc_post_with_key_and_accept():
    client, transport, _ = make()
    client.list_tools()
    (request,) = transport.requests
    message = request.json()
    assert (request.method, request.url) == ("POST", env.MCP_URL)
    assert request.header("x-brain-key") == env.MCP_KEY
    assert request.header("accept") == "application/json, text/event-stream"
    assert request.header("content-type") == "application/json"
    assert message["jsonrpc"] == "2.0"
    assert "id" in message
    assert message["method"] == "tools/list"
    assert request.timeout == 7


def test_U22_list_tools_returns_names_from_plain_json_reply():
    client, _, _ = make(FakeBrain(tools=["search", "capture_thought"]))
    assert client.list_tools() == ["search", "capture_thought"]


def test_U23_sse_data_lines_are_read_like_plain_json():
    client, _, _ = make(FakeBrain(tools=["search", "capture_thought"], sse=True))
    assert client.list_tools() == ["search", "capture_thought"]


def test_U24_unauthorized_tools_list_stops_with_rows_not_loaded():
    wrong_key = "wrong-mcp-key-9999"
    client, _, _ = make(key=wrong_key)
    with pytest.raises(Stop) as stop:
        client.list_tools()
    assert stop.value.rows_loaded is False
    assert "-32001" in stop.value.reason
    assert wrong_key not in stop.value.reason


def test_U25_search_sends_only_query_holding_the_question_unchanged():
    question = "What  did we decide about\tthe delivery window? é"
    client, transport, _ = make()
    client.call_tool("search", {"query": question})
    (request,) = transport.requests
    message = request.json()
    assert message["method"] == "tools/call"
    assert message["params"] == {"name": "search", "arguments": {"query": question}}


def test_U26_json_rpc_error_reply_gives_ok_false_with_error_kept():
    question = "q-jsonrpc"
    client, _, _ = make(FakeBrain(search_failures={question: "jsonrpc"}))
    outcome = client.call_tool("search", {"query": question})
    assert (outcome.ok, outcome.text, outcome.is_error) == (False, None, None)
    assert "Internal error" in outcome.error


def test_U27_is_error_result_gives_ok_false_with_text_kept():
    question = "q-iserror"
    client, _, _ = make(FakeBrain(search_failures={question: "isError"}))
    outcome = client.call_tool("search", {"query": question})
    assert (outcome.ok, outcome.is_error, outcome.text) == (False, True, "Search error: match failed")


def test_U28_non_2xx_http_answer_gives_ok_false_with_status_in_error():
    question = "q-http"
    client, _, _ = make(FakeBrain(search_failures={question: "http"}))
    outcome = client.call_tool("search", {"query": question})
    assert (outcome.ok, outcome.text, outcome.is_error) == (False, None, None)
    assert "502" in outcome.error


def test_U29_transport_error_gives_ok_false_with_its_message():
    question = "q-transport"
    client, _, _ = make(FakeBrain(search_failures={question: "transport"}))
    outcome = client.call_tool("search", {"query": question})
    assert outcome == ToolOutcome(False, None, None, "timed out")


def test_U30_text_parsing_to_empty_results_gives_ok_true():
    question = "q-empty"
    client, _, _ = make(FakeBrain(search_results={question: []}))
    outcome = client.call_tool("search", {"query": question})
    assert outcome == ToolOutcome(True, json.dumps({"results": []}), False, None)


def test_U31_failed_call_is_sent_exactly_once():
    for kind in ["isError", "jsonrpc", "http", "transport"]:
        question = "q-" + kind
        client, transport, _ = make(FakeBrain(search_failures={question: kind}))
        outcome = client.call_tool("search", {"query": question})
        assert outcome.ok is False, kind
        assert len(transport.requests) == 1, kind


def test_U142_a_2xx_reply_that_is_not_json_is_a_failed_call_not_an_exception():
    page = Response(200, {"content-type": "text/html"}, b"<html>gateway login page</html>")
    transport = FakeTransport().route("POST", env.MCP_URL, lambda request: page)
    client = McpClient(env.MCP_URL, env.MCP_KEY, transport, 11)

    outcome = client.call_tool("search", {"query": "q"})

    assert outcome == ToolOutcome(False, None, None, "unreadable MCP reply (HTTP 200)")
