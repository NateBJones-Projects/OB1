"""The benchmark run: preflight, load, map, search, decide, observations, score."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Callable


@dataclass
class Options:
    """One run's operator choices (contracts/cli.md, run)."""

    run_dir: Any  # pathlib.Path; must not exist yet
    target: str  # "cloud" | "selfhosted"
    backend_revision: str  # 40 lowercase hex
    embedding_model: str
    consumer_model: str
    consumer_settings: dict
    timeout: float
    folder: Any  # pathlib.Path of the recipe folder (fixtures, score.py, verify_mapping.py)
    python: str  # interpreter for the child processes
    mcp_host: str  # host of the MCP URL, never the key


@dataclass
class Deps:
    """Everything the run reaches outside the process. Tests pass fakes."""

    mcp: Any  # McpClient
    rest: Any  # RestClient
    consumer: Any  # Consumer
    clock: Callable[[], str]  # UTC ISO-8601 timestamp
    run_child: Callable[..., Any]  # subprocess.run-compatible


def run(options, deps) -> int:
    if options.run_dir.exists():
        return 1
    raise NotImplementedError("pipeline.run")
