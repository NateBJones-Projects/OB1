"""urllib_transport against a loopback http.server (the only socket any test opens)."""

import contextlib
import socket
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest

from harness.http import urllib_transport
from harness.types import Response, TransportError


@contextlib.contextmanager
def serve(status=200, headers=None, body=b"", delay=0.0):
    """Loopback server. A `delay` holds the answer back until the test is done
    with the request: the handler waits on `release`, which the context sets on
    exit, so a timed-out client never leaves the handler sleeping."""
    release = threading.Event()

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            if delay:
                release.wait(delay)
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
    thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
    thread.start()
    try:
        yield "http://127.0.0.1:%d/" % server.server_address[1]
    finally:
        release.set()
        server.shutdown()
        server.server_close()


def test_U16_http_error_status_is_a_response():
    with serve(status=503, body=b"busy") as url:
        response = urllib_transport("GET", url, {}, None, 5)
    assert (response.status, response.body) == (503, b"busy")


def test_U17_http_header_names_come_back_lower_cased():
    with serve(headers={"Content-Range": "0-4/5", "X-Mixed-CASE": "v"}) as url:
        response = urllib_transport("GET", url, {}, None, 5)
    assert response.headers["content-range"] == "0-4/5"
    assert response.headers["x-mixed-case"] == "v"
    assert not any(name != name.lower() for name in response.headers)


@contextlib.contextmanager
def closed_port_url():
    """A loopback port nothing listens on: bind and listen to learn a free port,
    then close it before use. (Holding a bound, non-listening socket instead
    makes macOS hang the connect rather than refuse it, so the port is released;
    the OS hands out ephemeral ports in rotation, so immediate reuse is
    vanishingly unlikely.)"""
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        probe.listen(0)
        port = probe.getsockname()[1]
    yield "http://127.0.0.1:%d/" % port


def test_U18_http_refused_connection_raises_transport_error():
    with closed_port_url() as url:
        with pytest.raises(TransportError):
            urllib_transport("GET", url, {}, None, 5)


def test_U19_http_server_slower_than_timeout_raises_transport_error():
    with serve(delay=30.0) as url:
        with pytest.raises(TransportError):
            urllib_transport("GET", url, {}, None, 0.2)


@pytest.mark.parametrize("failure", ["refused", "timed_out"])
def test_U20_transport_error_message_holds_no_header_value(failure):
    secret = "header-secret-value-0042"
    headers = {"x-brain-key": secret, "authorization": "Bearer " + secret}
    if failure == "refused":
        with closed_port_url() as url:
            with pytest.raises(TransportError) as caught:
                urllib_transport("GET", url, headers, None, 5)
    else:
        with serve(delay=30.0) as url:
            with pytest.raises(TransportError) as caught:
                urllib_transport("GET", url, headers, None, 0.2)
    assert secret not in str(caught.value)
