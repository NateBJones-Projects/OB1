"""urllib_transport against a loopback http.server (the only socket any test opens)."""

import contextlib
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest

from harness.http import urllib_transport
from harness.types import Response, TransportError


@contextlib.contextmanager
def serve(status=200, headers=None, body=b"", delay=0.0):
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            if delay:
                time.sleep(delay)
            try:
                self.send_response(status)
                for name, value in (headers or {}).items():
                    self.send_header(name, value)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            except OSError:
                pass

        def log_message(self, *args):
            pass

    server = HTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield "http://127.0.0.1:%d/" % server.server_address[1]
    finally:
        server.shutdown()
        server.server_close()


def test_U16_http_error_status_is_a_response():
    with serve(status=503, body=b"busy") as url:
        response = urllib_transport("GET", url, {}, None, 5)
    assert (response.status, response.body) == (503, b"busy")
