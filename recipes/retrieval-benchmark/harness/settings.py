"""Credentials from the environment or a mode-600 env file (spec FR-012)."""

from __future__ import annotations

from .types import Credentials

_FIELDS = (
    ("OB1_MCP_URL", "mcp_url"),
    ("OB1_MCP_KEY", "mcp_key"),
    ("SUPABASE_URL", "supabase_url"),
    ("SUPABASE_SERVICE_ROLE_KEY", "service_role_key"),
    ("OPENROUTER_API_KEY", "openrouter_key"),
)


def _read_env_file(path):
    values = {}
    with open(path, encoding="utf-8") as handle:
        for line in handle:
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            name, _, value = line.partition("=")
            values[name.strip()] = value.strip()
    return values


def load_credentials(environ, env_file) -> Credentials:
    from_file = _read_env_file(env_file) if env_file else {}
    values = {field: environ.get(name, from_file.get(name)) for name, field in _FIELDS}
    return Credentials(**values)


def validate_revision(value) -> str:
    raise NotImplementedError("settings.validate_revision")
