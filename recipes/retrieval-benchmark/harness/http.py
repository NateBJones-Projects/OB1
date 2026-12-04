"""The production transport over urllib (contracts/external-calls.md)."""

from __future__ import annotations

import urllib.error
import urllib.request

from .types import Response, TransportError


def _lower(headers):
    return {name.lower(): value for name, value in headers.items()}


def urllib_transport(method, url, headers, body, timeout) -> Response:
    request = urllib.request.Request(url, data=body, headers=dict(headers), method=method)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as answer:
            return Response(answer.status, _lower(answer.headers), answer.read())
    except urllib.error.HTTPError as answer:
        return Response(answer.code, _lower(answer.headers), answer.read())
    except (urllib.error.URLError, OSError) as err:
        raise TransportError("request failed: %s" % type(err).__name__) from None
