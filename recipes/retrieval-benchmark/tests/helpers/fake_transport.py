"""A Transport that routes requests to handlers and records every request.

A handler receives a Request and returns a Response (harness.types) or raises
TransportError. Routes match on method and URL prefix; the first match wins.
"""

from dataclasses import dataclass, field
from typing import Callable, Dict, List, Optional
from urllib.parse import parse_qsl, urlsplit

from harness.types import Response, TransportError


@dataclass
class Request:
    method: str
    url: str
    headers: Dict[str, str]
    body: Optional[bytes]
    timeout: float

    @property
    def path(self):
        return urlsplit(self.url).path

    @property
    def query(self):
        """Query parameters as a list of (name, value), decoded."""
        return parse_qsl(urlsplit(self.url).query, keep_blank_values=True)

    def header(self, name):
        """Case-insensitive header lookup."""
        for key, value in self.headers.items():
            if key.lower() == name.lower():
                return value
        return None

    def json(self):
        import json

        return json.loads(self.body.decode("utf-8"))


@dataclass
class FakeTransport:
    routes: List[tuple] = field(default_factory=list)
    requests: List[Request] = field(default_factory=list)

    def route(self, method: str, url_prefix: str, handler: Callable[[Request], Response]):
        self.routes.append((method.upper(), url_prefix, handler))
        return self

    def __call__(self, method, url, headers, body, timeout):
        request = Request(method.upper(), url, dict(headers), body, timeout)
        self.requests.append(request)
        for route_method, prefix, handler in self.routes:
            if route_method == request.method and url.startswith(prefix):
                return handler(request)
        raise TransportError(f"no fake route for {request.method} {urlsplit(url).netloc}{urlsplit(url).path}")

    def sent(self, method=None, prefix=None):
        """Recorded requests, optionally filtered by method and URL prefix."""
        return [
            r for r in self.requests
            if (method is None or r.method == method.upper()) and (prefix is None or r.url.startswith(prefix))
        ]


def json_response(value, status=200, headers=None):
    import json

    all_headers = {"content-type": "application/json"}
    all_headers.update(headers or {})
    return Response(status, all_headers, json.dumps(value).encode("utf-8"))


def refuse(request):
    """A handler that simulates a refused connection."""
    raise TransportError("connection refused")
