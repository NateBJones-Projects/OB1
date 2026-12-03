"""Placeholder credentials. Never a real key."""

MCP_URL = "https://brain.test/functions/v1/open-brain-mcp"
MCP_HOST = "brain.test"
MCP_KEY = "test-mcp-key-0001"
PROJECT_REF = "abcdefghijklmnopqrst"
SUPABASE_URL = f"https://{PROJECT_REF}.supabase.co"
SELFHOSTED_URL = "http://10.0.0.5:8000"
SERVICE_ROLE_KEY = "test-service-role-0001"
OPENROUTER_KEY = "sk-or-test-0001"
OPENROUTER_BASE = "https://openrouter.ai/api/v1"
# A JWT-shaped placeholder (three dot-separated base64url parts), for key-style tests.
JWT_LIKE = "eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.c2lnbmF0dXJlLXBsYWNlaG9sZGVy"

REVISION = "0123456789abcdef0123456789abcdef01234567"
CONSUMER_MODEL = "anthropic/claude-test"
EMBEDDING_MODEL = "openai/text-embedding-3-small"

CREDENTIAL_VALUES = (MCP_KEY, SERVICE_ROLE_KEY, OPENROUTER_KEY)


def environ(**overrides):
    """The five variables the harness reads (contracts/cli.md, Credentials)."""
    values = {
        "OB1_MCP_URL": MCP_URL,
        "OB1_MCP_KEY": MCP_KEY,
        "SUPABASE_URL": SUPABASE_URL,
        "SUPABASE_SERVICE_ROLE_KEY": SERVICE_ROLE_KEY,
        "OPENROUTER_API_KEY": OPENROUTER_KEY,
    }
    values.update(overrides)
    return {k: v for k, v in values.items() if v is not None}
