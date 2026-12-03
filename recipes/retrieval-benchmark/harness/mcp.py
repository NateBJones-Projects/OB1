"""Minimal MCP client: JSON-RPC 2.0 over stateless Streamable HTTP (research R3)."""

from __future__ import annotations

import itertools
import json
from typing import List

from .types import ToolOutcome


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
        message = json.loads(self._post("tools/list", {}).body.decode("utf-8"))
        return [tool["name"] for tool in message["result"]["tools"]]

    def call_tool(self, name, arguments) -> ToolOutcome:
        raise NotImplementedError("McpClient.call_tool")
