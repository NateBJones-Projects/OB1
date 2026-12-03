"""Stream P: harness/pipeline.py, the benchmark run, over the fakes in tests/helpers."""

import io
import json
import subprocess
import sys

from harness import pipeline
from harness.consumer import Consumer
from harness.mcp import McpClient
from harness.rest import RestClient
from tests.helpers import env, paths
from tests.helpers.fake_brain import FakeBrain
from tests.helpers.fake_openrouter import FakeOpenRouter
from tests.helpers.fake_transport import FakeTransport, refuse

CLOCK = "2026-12-03T00:00:00Z"
TIMEOUT = 60.0


class World:
    """One fake world plus the real clients over it, ready for pipeline.run."""

    def __init__(self, tmp_path, brain=None, router=None, folder=None, run_child=None):
        self.transport = FakeTransport()
        self.brain = (brain or FakeBrain()).install(self.transport)
        self.router = (router or FakeOpenRouter()).install(self.transport)
        self.run_dir = tmp_path / "run-1"
        self.out = io.StringIO()
        self.err = io.StringIO()
        self.options = pipeline.Options(
            run_dir=self.run_dir,
            target="cloud",
            backend_revision=env.REVISION,
            embedding_model=env.EMBEDDING_MODEL,
            consumer_model=env.CONSUMER_MODEL,
            consumer_settings={"max_tokens": 32},
            timeout=TIMEOUT,
            folder=folder or paths.FOLDER,
            python=sys.executable,
            mcp_host=env.MCP_HOST,
        )
        self.deps = pipeline.Deps(
            mcp=McpClient(env.MCP_URL, env.MCP_KEY, self.transport, TIMEOUT),
            rest=RestClient(env.SUPABASE_URL, env.SERVICE_ROLE_KEY, self.transport, TIMEOUT),
            consumer=Consumer(env.OPENROUTER_KEY, env.CONSUMER_MODEL, {"max_tokens": 32}, self.transport, TIMEOUT),
            clock=lambda: CLOCK,
            run_child=run_child or subprocess.run,
        )

    def run(self):
        return pipeline.run(self.options, self.deps)

    def json(self, name):
        return json.loads((self.run_dir / name).read_text(encoding="utf-8"))


def test_U86_an_existing_run_directory_is_refused_before_any_network_call(tmp_path):
    world = World(tmp_path)
    world.run_dir.mkdir()
    (world.run_dir / "verified-map.json").write_text("[]\n", encoding="utf-8")

    code = world.run()

    assert code == 1
    assert world.transport.requests == []
    assert (world.run_dir / "verified-map.json").read_text(encoding="utf-8") == "[]\n"
