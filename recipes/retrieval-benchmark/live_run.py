"""Command line for the retrieval benchmark live run (contracts/cli.md).

Run from this folder: python3 -B live_run.py <run|cleanup|wipe|scan> ...
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit

from harness import ops, pipeline
from harness.consumer import Consumer
from harness.http import urllib_transport
from harness.mcp import McpClient
from harness.rest import RestClient
from harness.settings import load_credentials, validate_revision, validate_supabase_url
from harness.types import Stop

FOLDER = Path(__file__).resolve().parent


class _Usage(Exception):
    """A usage error: exit code 2."""


class _Parser(argparse.ArgumentParser):
    def error(self, message):
        raise _Usage(message)


def _json_object(text):
    try:
        value = json.loads(text)
    except ValueError:
        raise argparse.ArgumentTypeError("must be valid JSON")
    if not isinstance(value, dict):
        raise argparse.ArgumentTypeError("must be a JSON object")
    return value


def _parser():
    parser = _Parser(prog="live_run.py")
    commands = parser.add_subparsers(dest="command", required=True)
    run = commands.add_parser("run")
    run.add_argument("--run-dir", required=True)
    run.add_argument("--target", required=True, choices=("cloud", "selfhosted"))
    run.add_argument("--backend-revision", required=True)
    run.add_argument("--embedding-model", required=True)
    run.add_argument("--consumer-model", required=True)
    run.add_argument("--timeout", type=float, default=60.0)
    run.add_argument("--consumer-settings", type=_json_object, default='{"max_tokens": 32}')
    for name in ("cleanup", "scan"):
        commands.add_parser(name).add_argument("--run-dir", required=True)
    commands.add_parser("wipe")
    for command in commands.choices.values():
        command.add_argument("--env-file", default=None)
    return parser


def main(argv=None, *, environ=None, transport=None, read_line=None, out=None, err=None,
         run_child=None, clock=None) -> int:
    """Parse argv and dispatch. Every keyword is injectable for tests; None means the real thing."""
    err = sys.stderr if err is None else err
    out = sys.stdout if out is None else out
    try:
        args = _parser().parse_args(argv)
    except _Usage as usage:
        err.write("usage error: %s\n" % usage)
        return 2
    environ = os.environ if environ is None else environ
    transport = urllib_transport if transport is None else transport
    try:
        credentials = load_credentials(environ, args.env_file)
    except Stop as stop:
        err.write(" ".join(stop.reason.split()) + "\n")
        return 1
    needed = {
        "run": ("OB1_MCP_URL", "OB1_MCP_KEY", "SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "OPENROUTER_API_KEY"),
        "cleanup": ("SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY"),
        "wipe": ("SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY"),
        "scan": (),
    }[args.command]
    missing = _missing(credentials, needed)
    if missing:
        err.write("missing environment variable: %s\n" % missing)
        return 1
    if args.command == "scan":
        hits = ops.scan(args.run_dir, credentials)
        for path in hits:
            out.write("credential found in: %s\n" % path)
        return 1 if hits else 0
    try:
        validate_supabase_url(credentials.supabase_url)
    except Stop as stop:
        err.write("SUPABASE_URL: %s\n" % " ".join(stop.reason.split()))
        return 1
    if args.command in ("cleanup", "wipe"):
        rest = RestClient(credentials.supabase_url, credentials.service_role_key, transport, 60.0)
        try:
            if args.command == "cleanup":
                ops.cleanup(args.run_dir, rest)
                out.write("Cleanup done: the benchmark rows were deleted and the brain is empty.\n")
            else:
                ops.wipe(rest, read_line or sys.stdin.readline, lambda text: (out.write(text), out.flush()))
                out.write("\nThe brain holds no thoughts.\n")
        except Stop as stop:
            err.write(" ".join(stop.reason.split()) + "\n")
            return 1
        return 0
    try:
        validate_revision(args.backend_revision)
    except Stop as stop:
        err.write("--backend-revision: %s\n" % " ".join(stop.reason.split()))
        return 1
    timeout = args.timeout
    options = pipeline.Options(
        run_dir=Path(args.run_dir),
        target=args.target,
        backend_revision=args.backend_revision,
        embedding_model=args.embedding_model,
        consumer_model=args.consumer_model,
        consumer_settings=args.consumer_settings,
        timeout=timeout,
        folder=FOLDER,
        python=sys.executable,
        mcp_host=urlsplit(credentials.mcp_url).hostname,
    )
    deps = pipeline.Deps(
        mcp=McpClient(credentials.mcp_url, credentials.mcp_key, transport, timeout),
        rest=RestClient(credentials.supabase_url, credentials.service_role_key, transport, timeout),
        consumer=Consumer(credentials.openrouter_key, options.consumer_model, options.consumer_settings,
                          transport, timeout),
        clock=clock or _utc_now,
        run_child=run_child or subprocess.run,
        err=err,
    )
    code = pipeline.run(options, deps)
    if code == 0:
        report = json.loads((options.run_dir / "report.json").read_text(encoding="utf-8"))
        out.write("Run complete: %s\n" % options.run_dir)
        for line in pipeline.headline_lines(report):
            out.write("  %s\n" % line)
        out.write("The benchmark rows are still in the brain. Remove them with: "
                  "python3 -B live_run.py cleanup --run-dir %s\n" % options.run_dir)
    return code


_VARIABLES = {
    "OB1_MCP_URL": "mcp_url",
    "OB1_MCP_KEY": "mcp_key",
    "SUPABASE_URL": "supabase_url",
    "SUPABASE_SERVICE_ROLE_KEY": "service_role_key",
    "OPENROUTER_API_KEY": "openrouter_key",
}


def _missing(credentials, names):
    """The first of the named variables that has no value, or None."""
    for name in names:
        if not getattr(credentials, _VARIABLES[name]):
            return name
    return None


def _utc_now():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
