"""Minimal MCP client: JSON-RPC 2.0 over stateless Streamable HTTP (research R3)."""

from __future__ import annotations

import itertools
import json
from typing import List

from .types import Stop, ToolOutcome, TransportError


class McpClient:
    def __init__(self, url, key, transport, timeout):
        self.url = url
        self.key = key
        self.transport = transport
        self.timeout = timeout
        self._ids = itertools.count(1)

    def _post(self, method, params):
        message = {"jsonrpc": "2.0", "id": next(self._ids), "method": method, "params": params}
        headers = {
            "content-type": "application/json",
            "accept": "application/json, text/event-stream",
            "x-brain-key": self.key,
        }
        body = json.dumps(message).encode("utf-8")
        return self.transport("POST", self.url, headers, body, self.timeout)

    def list_tools(self) -> List[str]:
        message = _decode(self._post("tools/list", {}))
        if "error" in message:
            error = message["error"]
            raise Stop("MCP tools/list failed (%s): %s" % (error.get("code"), error.get("message")), False)
        return [tool["name"] for tool in message["result"]["tools"]]

    def call_tool(self, name, arguments) -> ToolOutcome:
        try:
            response = self._post("tools/call", {"name": name, "arguments": arguments})
        except TransportError as err:
            return ToolOutcome(False, None, None, str(err))
        if not 200 <= response.status < 300:
            return ToolOutcome(False, None, None, "HTTP %d" % response.status)
        try:
            message = _decode(response)
        except ValueError:
            return ToolOutcome(False, None, None, "unreadable MCP reply (HTTP %d)" % response.status)
        if "error" in message:
            return ToolOutcome(False, None, None, json.dumps(message["error"]))
        result = message["result"]
        text = "".join(part.get("text", "") for part in result.get("content", []))
        if result.get("isError"):
            return ToolOutcome(False, text, True, None)
        return ToolOutcome(True, text, False, None)


def _decode(response):
    """The JSON-RPC message in a plain JSON body or in SSE data lines."""
    text = response.body.decode("utf-8")
    if text.lstrip().startswith("{"):
        return json.loads(text)
    data = [line[5:].strip() for line in text.splitlines() if line.startswith("data:")]
    return json.loads("\n".join(data))
