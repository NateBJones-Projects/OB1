"""cleanup, wipe and scan (spec FR-013, FR-023, SC-005)."""

from __future__ import annotations

from typing import List


def cleanup(run_dir, rest) -> None:
    raise NotImplementedError("ops.cleanup")


def wipe(rest, read_line, write) -> None:
    raise NotImplementedError("ops.wipe")


def scan(run_dir, credentials) -> List[str]:
    raise NotImplementedError("ops.scan")
