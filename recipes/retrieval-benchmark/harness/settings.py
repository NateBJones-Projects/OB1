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


def load_credentials(environ, env_file) -> Credentials:
    values = {field: environ.get(name) for name, field in _FIELDS}
    return Credentials(**values)


def validate_revision(value) -> str:
    raise NotImplementedError("settings.validate_revision")
