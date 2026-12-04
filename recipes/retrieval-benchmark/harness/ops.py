"""cleanup, wipe and scan (spec FR-013, FR-023, SC-005)."""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import List
from urllib.parse import parse_qs, urlsplit

from .types import Stop

_SHAPES = re.compile(rb"sb_secret_|sk-or-|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+")


def cleanup(run_dir, rest) -> None:
    map_path = Path(run_dir) / "verified-map.json"
    if not map_path.is_file():
        raise Stop("no verified-map.json in the run directory; nothing was deleted (use wipe to clear the brain)")
    entries = json.loads(map_path.read_text(encoding="utf-8"))
    rest.delete_ids([entry["backend_id"] for entry in entries])
    remaining = rest.count()
    if remaining != 0:
        raise Stop(
            "cleanup left %d thought(s) in the brain; run live_run.py wipe to remove them" % remaining
        )


def wipe(rest, read_line, write) -> None:
    identifier = rest.identifier()
    count = rest.count()
    if count == 0:
        return
    write("Target %s holds %d thought(s). Type the target identifier to delete them all: " % (identifier, count))
    typed = read_line()
    if typed.endswith("\n"):
        typed = typed[:-1]
    if typed != identifier:
        raise Stop("input did not match the target identifier; nothing was deleted")
    rest.delete_all()
    remaining = rest.count()
    if remaining != 0:
        raise Stop("wipe left %d thought(s) in the brain; check the service-role key and retry" % remaining)


def scan(run_dir, credentials) -> List[str]:
    values = [
        credentials.mcp_key,
        credentials.service_role_key,
        credentials.openrouter_key,
    ]
    if credentials.mcp_url:
        values.extend(parse_qs(urlsplit(credentials.mcp_url).query).get("key", []))
    needles = [value.encode("utf-8") for value in values if value]
    hits = []
    for path in sorted(Path(run_dir).rglob("*")):
        if path.is_file():
            data = path.read_bytes()
            if _SHAPES.search(data) or any(needle in data for needle in needles):
                hits.append(str(path))
    return hits
