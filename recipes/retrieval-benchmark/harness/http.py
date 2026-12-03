"""The production transport over urllib (contracts/external-calls.md)."""

from __future__ import annotations

import urllib.error
import urllib.request

from .types import Response


def urllib_transport(method, url, headers, body, timeout) -> Response:
    request = urllib.request.Request(url, data=body, headers=dict(headers), method=method)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as answer:
            return Response(answer.status, {}, answer.read())
    except urllib.error.HTTPError as answer:
        return Response(answer.code, {}, answer.read())
