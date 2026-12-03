"""The benchmark run: preflight, load, map, search, decide, observations, score."""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any, Callable

from .consumer import PROMPT_VERSION
from .types import Stop

HARNESS_VERSION = "1"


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
    options.run_dir.mkdir(parents=True)
    meta = {
        "harness_version": HARNESS_VERSION,
        "started_at": deps.clock(),
        "target": options.target,
        "identifier": deps.rest.identifier(),
        "mcp_host": options.mcp_host,
        "backend_revision": options.backend_revision,
        "embedding_model": options.embedding_model,
        "consumer_model": options.consumer_model,
        "consumer_settings": options.consumer_settings,
        "prompt_version": PROMPT_VERSION,
    }
    (options.run_dir / "run.json").write_text(json.dumps(meta, indent=2) + "\n", encoding="utf-8")
    try:
        if not {"capture_thought", "search"} <= set(deps.mcp.list_tools()):
            return 1
        deps.consumer.check_key()
        deps.rest.count()
    except Stop:
        return 1
    return 1
