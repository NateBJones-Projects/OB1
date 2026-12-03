import os

import pytest

from harness import settings
from harness.types import Stop
from tests.helpers import env


def test_U61_reads_five_variables_from_environment():
    creds = settings.load_credentials(env.environ(), None)
    assert creds.mcp_url == env.MCP_URL
    assert creds.mcp_key == env.MCP_KEY
    assert creds.supabase_url == env.SUPABASE_URL
    assert creds.service_role_key == env.SERVICE_ROLE_KEY
    assert creds.openrouter_key == env.OPENROUTER_KEY
