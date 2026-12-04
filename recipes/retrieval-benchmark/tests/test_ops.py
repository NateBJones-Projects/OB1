import json

import pytest

from harness import ops
from harness.types import Credentials, Stop
from tests.helpers import env

IDENTIFIER = env.PROJECT_REF


class FakeRest:
    """In-test stand-in for RestClient: same method names, records calls."""

    def __init__(self, counts=(0,), identifier=IDENTIFIER):
        self._counts = list(counts)
        self._identifier = identifier
        self.calls = []

    def identifier(self):
        self.calls.append(("identifier",))
        return self._identifier

    def count(self):
        self.calls.append(("count",))
        if len(self._counts) > 1:
            return self._counts.pop(0)
        return self._counts[0]

    def delete_ids(self, ids):
        self.calls.append(("delete_ids", list(ids)))

    def delete_all(self):
        self.calls.append(("delete_all",))


def _write_map(run_dir, n=19):
    entries = [
        {"fixture_id": "f%02d" % i, "backend_id": "id-%02d" % i, "text_sha256": "0" * 64}
        for i in range(n)
    ]
    (run_dir / "verified-map.json").write_text(json.dumps(entries), encoding="utf-8")
    return entries


def test_U69_cleanup_deletes_exactly_the_maps_backend_ids_in_one_call(tmp_path):
    entries = _write_map(tmp_path)
    rest = FakeRest(counts=(0,))
    ops.cleanup(tmp_path, rest)
    deletes = [call for call in rest.calls if call[0] in ("delete_ids", "delete_all")]
    assert deletes == [("delete_ids", [e["backend_id"] for e in entries])]
    assert len(deletes[0][1]) == 19


def test_U70_cleanup_succeeds_when_count_afterwards_is_zero(tmp_path):
    _write_map(tmp_path)
    rest = FakeRest(counts=(0,))
    ops.cleanup(tmp_path, rest)
    assert rest.calls[-1] == ("count",)


def test_U71_cleanup_fails_naming_wipe_when_count_afterwards_is_above_zero(tmp_path):
    _write_map(tmp_path)
    rest = FakeRest(counts=(25,))
    with pytest.raises(Stop) as excinfo:
        ops.cleanup(tmp_path, rest)
    assert "wipe" in str(excinfo.value)
    assert "\n" not in str(excinfo.value)


def test_U147_cleanup_fails_when_exactly_one_row_is_left(tmp_path):
    _write_map(tmp_path)
    rest = FakeRest(counts=(1,))
    with pytest.raises(Stop) as excinfo:
        ops.cleanup(tmp_path, rest)
    assert "cleanup left 1 thought(s)" in str(excinfo.value)


def test_U72_cleanup_without_a_map_fails_before_any_request(tmp_path):
    rest = FakeRest()
    with pytest.raises(Stop) as excinfo:
        ops.cleanup(tmp_path, rest)
    assert "verified-map.json" in str(excinfo.value)
    assert rest.calls == []


def test_U73_wipe_shows_identifier_and_count_before_asking():
    rest = FakeRest(counts=(5,))
    shown = []
    events = []

    def read_line():
        events.append("read")
        return "wrong\n"

    def write(text):
        events.append("write")
        shown.append(text)

    with pytest.raises(Stop):
        ops.wipe(rest, read_line, write)
    output = "".join(shown)
    assert IDENTIFIER in output
    assert "5" in output
    assert events.index("write") < events.index("read")


def test_U74_wipe_on_count_zero_returns_without_reading_input():
    rest = FakeRest(counts=(0,))

    def read_line():
        raise AssertionError("must not read input")

    ops.wipe(rest, read_line, lambda text: None)
    assert ("delete_all",) not in rest.calls


def test_U75_wipe_with_a_different_identifier_deletes_nothing_and_fails():
    rest = FakeRest(counts=(5,))
    with pytest.raises(Stop):
        ops.wipe(rest, lambda: "some-other-project\n", lambda text: None)
    assert ("delete_all",) not in rest.calls
    assert not [c for c in rest.calls if c[0] == "delete_ids"]


def test_U76_wipe_with_a_leading_space_deletes_nothing_and_fails():
    rest = FakeRest(counts=(5,))
    with pytest.raises(Stop):
        ops.wipe(rest, lambda: " " + IDENTIFIER + "\n", lambda text: None)
    assert ("delete_all",) not in rest.calls


def test_U77_wipe_with_the_exact_identifier_deletes_all_then_confirms_zero():
    rest = FakeRest(counts=(5, 0))
    ops.wipe(rest, lambda: IDENTIFIER + "\n", lambda text: None)
    calls = [c[0] for c in rest.calls]
    assert calls.count("delete_all") == 1
    assert calls[-1] == "count"
    assert calls.index("delete_all") < len(calls) - 1
    # the confirmation is a real check: rows left after the delete are a failure
    leftover = FakeRest(counts=(5, 2))
    with pytest.raises(Stop):
        ops.wipe(leftover, lambda: IDENTIFIER, lambda text: None)


def _creds(**overrides):
    values = {
        "mcp_url": env.MCP_URL,
        "mcp_key": env.MCP_KEY,
        "supabase_url": env.SUPABASE_URL,
        "service_role_key": env.SERVICE_ROLE_KEY,
        "openrouter_key": env.OPENROUTER_KEY,
    }
    values.update(overrides)
    return Credentials(**values)


def test_U78_scan_reports_a_file_containing_the_mcp_key(tmp_path):
    (tmp_path / "clean.txt").write_text("nothing here", encoding="utf-8")
    (tmp_path / "leak.txt").write_text("x " + env.MCP_KEY + " y", encoding="utf-8")
    hits = ops.scan(tmp_path, _creds())
    assert hits == [str(tmp_path / "leak.txt")]


def test_U79_scan_reports_a_file_containing_the_service_role_key(tmp_path):
    (tmp_path / "leak.txt").write_text(env.SERVICE_ROLE_KEY, encoding="utf-8")
    assert ops.scan(tmp_path, _creds()) == [str(tmp_path / "leak.txt")]


def test_U80_scan_reports_a_file_containing_the_openrouter_key(tmp_path):
    (tmp_path / "leak.txt").write_text(env.OPENROUTER_KEY, encoding="utf-8")
    assert ops.scan(tmp_path, _creds()) == [str(tmp_path / "leak.txt")]


def test_U81_scan_reports_a_file_containing_the_key_value_from_the_mcp_url(tmp_path):
    url_key = "urlkeyvalue0123456789"
    creds = _creds(mcp_url=env.MCP_URL + "?key=" + url_key)
    (tmp_path / "leak.txt").write_text("saw " + url_key + " here", encoding="utf-8")
    (tmp_path / "clean.txt").write_text("only the host " + env.MCP_HOST, encoding="utf-8")
    assert ops.scan(tmp_path, creds) == [str(tmp_path / "leak.txt")]


def test_U82_scan_reports_files_containing_generic_key_shapes(tmp_path):
    shapes = {
        "secret.txt": "sb_secret_" + "a" * 20,
        "router.txt": "token sk-or-v1-" + "b" * 20,
        "jwt.txt": env.JWT_LIKE,
    }
    for name, text in shapes.items():
        (tmp_path / name).write_text(text, encoding="utf-8")
    (tmp_path / "clean.txt").write_text("plain text. v1.2.3 and a.b.c are not secrets", encoding="utf-8")
    assert ops.scan(tmp_path, _creds()) == sorted(str(tmp_path / n) for n in shapes)


def test_U83_scan_output_lists_paths_only_never_the_matched_text(tmp_path):
    (tmp_path / "leak.txt").write_text("prefix " + env.MCP_KEY + " " + env.JWT_LIKE, encoding="utf-8")
    hits = ops.scan(tmp_path, _creds())
    assert hits == [str(tmp_path / "leak.txt")]


def test_U84_scan_on_a_clean_directory_returns_no_hit(tmp_path):
    (tmp_path / "a.txt").write_text("nothing secret", encoding="utf-8")
    sub = tmp_path / "nested"
    sub.mkdir()
    (sub / "b.json").write_text('{"ok": true}', encoding="utf-8")
    assert ops.scan(tmp_path, _creds()) == []


def test_U85_unset_credentials_are_not_searched_for(tmp_path):
    (tmp_path / "plain.txt").write_text("ordinary text", encoding="utf-8")
    empty = _creds(mcp_key="", service_role_key="", openrouter_key="", mcp_url="")
    for creds in (empty, Credentials()):
        assert ops.scan(tmp_path, creds) == []


def test_U148_wipe_fails_when_exactly_one_row_is_left_after_the_delete():
    rest = FakeRest(counts=(5, 1))
    with pytest.raises(Stop) as excinfo:
        ops.wipe(rest, lambda: IDENTIFIER + "\n", lambda text: None)
    assert "wipe left 1 thought(s)" in str(excinfo.value)


def test_U149_scan_reports_a_credential_in_a_nested_file(tmp_path):
    nested = tmp_path / "sub" / "dir"
    nested.mkdir(parents=True)
    (nested / "leak.json").write_text(json.dumps({"key": env.MCP_KEY}), encoding="utf-8")
    assert ops.scan(tmp_path, _creds()) == [str(nested / "leak.json")]
