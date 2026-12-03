"""McpClient over the fake transport and fake brain."""

import json

import pytest

from harness.mcp import McpClient
from harness.types import Stop, ToolOutcome, TransportError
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
