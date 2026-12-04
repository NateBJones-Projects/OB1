"""One fake world (brain, OpenRouter, transport) and a way to call live_run.main on it.

Shared by test_cli.py and test_acceptance.py, which drive the same entry point
and differ only in what they assert about the result.
"""

import io

import pytest

import live_run
from tests.helpers import env
from tests.helpers.fake_brain import FakeBrain
from tests.helpers.fake_openrouter import FakeOpenRouter
from tests.helpers.fake_transport import FakeTransport

CLOCK = "2026-12-03T00:00:00Z"


class LiveWorld:
    """The fakes installed on one transport, and live_run.main with captured output."""

    def __init__(self, tmp_path, brain=None, router=None):
        self.tmp_path = tmp_path
        self.transport = FakeTransport()
        self.brain = (brain or FakeBrain()).install(self.transport)
        self.router = (router or FakeOpenRouter()).install(self.transport)
        self.run_dir = tmp_path / "run-1"
        self.out = io.StringIO()
        self.err = io.StringIO()

    def main(self, argv, environ=None, read_line=None, run_child=None):
        self.out = io.StringIO()
        self.err = io.StringIO()
        return live_run.main(
            argv,
            environ=env.environ() if environ is None else environ,
            transport=self.transport,
            read_line=read_line or (lambda: pytest.fail("unexpected prompt")),
            out=self.out,
            err=self.err,
            run_child=run_child,
            clock=lambda: CLOCK,
        )

    def run_args(self, **overrides):
        flags = {
            "--run-dir": str(self.run_dir),
            "--target": "cloud",
            "--backend-revision": env.REVISION,
            "--embedding-model": env.EMBEDDING_MODEL,
            "--consumer-model": env.CONSUMER_MODEL,
        }
        flags.update(overrides)
        argv = ["run"]
        for name, value in flags.items():
            if value is not None:
                argv += [name, value]
        return argv

    def run(self, **overrides):
        return self.main(self.run_args(**overrides))
