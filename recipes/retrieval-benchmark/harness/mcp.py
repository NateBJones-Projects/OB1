"""Minimal MCP client: JSON-RPC 2.0 over stateless Streamable HTTP (research R3)."""

from __future__ import annotations

from typing import List

from .types import ToolOutcome


class McpClient:
    def __init__(self, url, key, transport, timeout):
        self.url = url
        self.key = key
        self.transport = transport
        self.timeout = timeout

    def list_tools(self) -> List[str]:
        raise NotImplementedError("McpClient.list_tools")

    def call_tool(self, name, arguments) -> ToolOutcome:
        raise NotImplementedError("McpClient.call_tool")
