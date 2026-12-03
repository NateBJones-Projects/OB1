"""Command line for the retrieval benchmark live run (contracts/cli.md).

Run from this folder: python3 -B live_run.py <run|cleanup|wipe|scan> ...
"""

from __future__ import annotations

import sys


def main(argv=None, *, environ=None, transport=None, read_line=None, out=None, err=None,
         run_child=None, clock=None) -> int:
    """Parse argv and dispatch. Every keyword is injectable for tests; None means the real thing."""
    raise NotImplementedError("live_run.main")


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
