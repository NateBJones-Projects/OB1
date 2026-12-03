"""Shared names and data shapes for the harness modules (the seams).

Behavior lives in the modules and their tests, never here.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Callable, Dict, Optional


@dataclass(frozen=True)
class Response:
    """One HTTP answer. Header names are lower-cased."""

    status: int
    headers: Dict[str, str]
    body: bytes


class TransportError(Exception):
    """A network failure or timeout. The message never holds a credential."""


# method, url, headers, body, timeout seconds -> Response (or raises TransportError)
Transport = Callable[[str, str, Dict[str, str], Optional[bytes], float], Response]


@dataclass(frozen=True)
class ToolOutcome:
    """One MCP tool call (contracts/external-calls.md, "MCP")."""

    ok: bool
    text: Optional[str]
    is_error: Optional[bool]
    error: Optional[str]


@dataclass(frozen=True)
class ConsumerReply:
    """One consumer call (data-model.md, Consumer record cases[]; spec FR-025)."""

    label: Optional[str]
    reply_text: Optional[str]
    served_model: Optional[str]
    provider: Optional[str]
    usage: Optional[dict]
    error_message: Optional[str]


class Stop(Exception):
    """A stop condition. reason is one line; rows_loaded says whether the brain now holds benchmark rows."""

    def __init__(self, reason: str, rows_loaded: bool = False):
        super().__init__(reason)
        self.reason = reason
        self.rows_loaded = rows_loaded


@dataclass(frozen=True)
class Credentials:
    """Operator settings that carry or locate secrets. Any may be None until a subcommand needs it."""

    mcp_url: Optional[str] = None
    mcp_key: Optional[str] = None
    supabase_url: Optional[str] = None
    service_role_key: Optional[str] = None
    openrouter_key: Optional[str] = None
