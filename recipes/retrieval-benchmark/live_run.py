"""Command line for the retrieval benchmark live run (contracts/cli.md).

Run from this folder: python3 -B live_run.py <run|cleanup|wipe|scan> ...
"""

from __future__ import annotations

import argparse
import sys


class _Usage(Exception):
    """A usage error: exit code 2."""


class _Parser(argparse.ArgumentParser):
    def error(self, message):
        raise _Usage(message)


def _parser():
    parser = _Parser(prog="live_run.py")
    commands = parser.add_subparsers(dest="command", required=True)
    run = commands.add_parser("run")
    run.add_argument("--run-dir", required=True)
    run.add_argument("--target", required=True, choices=("cloud", "selfhosted"))
    run.add_argument("--backend-revision", required=True)
    run.add_argument("--embedding-model", required=True)
    run.add_argument("--consumer-model", required=True)
    for name in ("cleanup", "wipe", "scan"):
        commands.add_parser(name)
    return parser


def main(argv=None, *, environ=None, transport=None, read_line=None, out=None, err=None,
         run_child=None, clock=None) -> int:
    """Parse argv and dispatch. Every keyword is injectable for tests; None means the real thing."""
    err = sys.stderr if err is None else err
    try:
        _parser().parse_args(argv)
    except _Usage as usage:
        err.write("usage error: %s\n" % usage)
        return 2
    raise NotImplementedError("live_run.main")


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
