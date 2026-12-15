"""Credentials from the environment or a mode-600 env file (spec FR-012)."""

from __future__ import annotations

import os
import re
from urllib.parse import urlsplit

from .types import Credentials, Stop

_FIELDS = (
    ("OB1_MCP_URL", "mcp_url"),
    ("OB1_MCP_KEY", "mcp_key"),
    ("SUPABASE_URL", "supabase_url"),
    ("SUPABASE_SERVICE_ROLE_KEY", "service_role_key"),
    ("OPENROUTER_API_KEY", "openrouter_key"),
)

_REVISION = re.compile(r"[0-9a-f]{40}")


def _read_env_file(path):
    mode = os.stat(path).st_mode & 0o777
    if mode & 0o077:
        raise Stop("env file mode %04o grants group or other access; run chmod 600 on it" % mode)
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
    if not isinstance(value, str) or not _REVISION.fullmatch(value):
        raise Stop("backend revision must be exactly 40 lowercase hex characters")
    return value


def _scheme_and_hostname(value):
    """The URL's scheme and hostname, or (None, None) when it does not parse."""
    try:
        parts = urlsplit(value)
        parts.port  # a non-numeric port raises here, not in urlsplit
    except ValueError:
        return None, None
    return parts.scheme, parts.hostname


def validate_supabase_url(value) -> str:
    """Stop before the service-role key is sent to a URL that cannot be right.

    Plain http is accepted for self-hosted stacks, which often have no TLS.
    Supabase Cloud always has https, so http to a Cloud host is refused.
    """
    scheme, hostname = _scheme_and_hostname(value)
    if scheme not in ("http", "https") or not hostname:
        raise Stop("Supabase URL must be an http:// or https:// URL with a hostname")
    if scheme == "http" and hostname.endswith(".supabase.co"):
        raise Stop("Supabase URL must use https:// for a Supabase Cloud host, "
                   "so the service-role key is not sent unencrypted")
    return value
