"""The production transport over urllib (contracts/external-calls.md)."""

from __future__ import annotations

from .types import Response


def urllib_transport(method, url, headers, body, timeout) -> Response:
    raise NotImplementedError("harness.http.urllib_transport")
