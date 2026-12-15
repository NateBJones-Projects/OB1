"""harness/settings.py: credentials from the environment and env files, and revision validation."""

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


def _write_env_file(tmp_path, text, mode=0o600):
    path = tmp_path / "creds.env"
    path.write_text(text, encoding="utf-8")
    os.chmod(path, mode)
    return path


def test_U62_env_file_lines_read_ignoring_blanks_and_comments(tmp_path):
    path = _write_env_file(
        tmp_path,
        "# a comment\n\nOB1_MCP_KEY=file-mcp-key\nSUPABASE_URL=https://file.test\n  \n# another\n",
    )
    creds = settings.load_credentials({}, str(path))
    assert creds.mcp_key == "file-mcp-key"
    assert creds.supabase_url == "https://file.test"
    assert creds.openrouter_key is None


def test_U63_environment_wins_over_env_file(tmp_path):
    path = _write_env_file(tmp_path, "OB1_MCP_KEY=from-file\nOPENROUTER_API_KEY=file-or\n")
    creds = settings.load_credentials({"OB1_MCP_KEY": "from-env"}, str(path))
    assert creds.mcp_key == "from-env"
    assert creds.openrouter_key == "file-or"


def test_U64_env_file_with_mode_600_is_accepted(tmp_path):
    path = _write_env_file(tmp_path, "OB1_MCP_KEY=file-key\n", mode=0o600)
    assert settings.load_credentials({}, str(path)).mcp_key == "file-key"


@pytest.mark.parametrize("mode, shown", [(0o640, "0640"), (0o604, "0604")])
def test_U65_env_file_with_group_or_other_bits_is_refused(tmp_path, mode, shown):
    path = _write_env_file(tmp_path, "OB1_MCP_KEY=secret-value-xyz\n", mode=mode)
    with pytest.raises(Stop) as excinfo:
        settings.load_credentials({}, str(path))
    message = str(excinfo.value)
    assert shown in message
    assert "secret-value-xyz" not in message
    assert "\n" not in message


def test_U66_revision_of_40_lowercase_hex_is_accepted():
    assert settings.validate_revision(env.REVISION) == env.REVISION


@pytest.mark.parametrize("bad", [env.REVISION[:39], env.REVISION + "a"], ids=["39-characters", "41-characters"])
def test_U67_revision_of_39_or_41_characters_is_rejected(bad):
    with pytest.raises(Stop):
        settings.validate_revision(bad)


def test_U68_revision_with_uppercase_hex_is_rejected():
    with pytest.raises(Stop):
        settings.validate_revision(env.REVISION.replace("abcdef", "ABCDEF"))


@pytest.mark.parametrize(
    "url",
    [env.SUPABASE_URL, env.SELFHOSTED_URL, "http://localhost:8000"],
    ids=["cloud-https", "selfhosted-http-lan", "selfhosted-http-localhost"],
)
def test_U153_a_supabase_url_with_an_http_scheme_and_a_hostname_is_accepted_unchanged(url):
    assert settings.validate_supabase_url(url) == url


@pytest.mark.parametrize(
    "bad",
    [
        env.PROJECT_REF + ".supabase.co",
        "https://:8000",
        "https:///rest/v1",
        "ftp://brain.test",
        "http://[::1",
        "http://localhost:80a0",
    ],
    ids=["no-scheme", "no-hostname", "empty-hostname", "not-http", "broken-ipv6", "non-numeric-port"],
)
def test_U154_a_supabase_url_without_an_http_scheme_or_a_hostname_is_rejected_in_one_line(bad):
    with pytest.raises(Stop) as excinfo:
        settings.validate_supabase_url(bad)
    message = str(excinfo.value)
    assert bad not in message
    assert "\n" not in message


@pytest.mark.parametrize(
    "url",
    ["http://%s.supabase.co" % env.PROJECT_REF, "HTTP://%s.SUPABASE.CO" % env.PROJECT_REF.upper()],
    ids=["lowercase", "uppercase"],
)
def test_U155_plain_http_to_a_supabase_cloud_host_is_rejected_naming_https(url):
    with pytest.raises(Stop) as excinfo:
        settings.validate_supabase_url(url)
    assert "https://" in str(excinfo.value)
