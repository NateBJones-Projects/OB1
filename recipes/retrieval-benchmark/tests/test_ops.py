"""cleanup, wipe and scan (spec FR-013, FR-023, SC-005), through a real RestClient over the fake brain."""

import json

import pytest

from harness import ops
from harness.rest import RestClient
from harness.types import Credentials, Response, Stop
from tests.helpers import env
from tests.helpers.fake_brain import FakeBrain
from tests.helpers.fake_transport import FakeTransport

IDENTIFIER = env.PROJECT_REF
THOUGHTS = env.SUPABASE_URL + "/rest/v1/thoughts"


def _world(rows=0, leave=None):
    """A RestClient over FakeTransport + FakeBrain holding `rows` rows.

    With `leave`, every DELETE removes all but the first `leave` rows, i.e. a
    delete that did not take (the brain's own DELETE always empties what it
    matches, so a leftover count needs this route in front of it)."""
    brain = FakeBrain()
    brain.add_rows(rows)
    transport = FakeTransport()
    if leave is not None:
        def partial_delete(request):
            brain.rows = brain.rows[:leave]
            return Response(204, {}, b"")

        transport.route("DELETE", THOUGHTS, partial_delete)
    brain.install(transport)
    rest = RestClient(env.SUPABASE_URL, env.SERVICE_ROLE_KEY, transport, 9)
    return rest, transport, brain


def _write_map(run_dir, ids):
    entries = [
        {"fixture_id": "f%02d" % i, "backend_id": backend_id, "text_sha256": "0" * 64}
        for i, backend_id in enumerate(ids)
    ]
    (run_dir / "verified-map.json").write_text(json.dumps(entries), encoding="utf-8")
    return entries


def _mapped_world(run_dir, extra=0):
    """19 mapped rows plus `extra` rows the map does not name."""
    rest, transport, brain = _world(rows=19 + extra)
    entries = _write_map(run_dir, [row["id"] for row in brain.rows[:19]])
    return rest, transport, brain, entries


def test_U69_cleanup_deletes_exactly_the_maps_backend_ids_in_one_call(tmp_path):
    rest, transport, _, entries = _mapped_world(tmp_path)
    ops.cleanup(tmp_path, rest)
    ids = [e["backend_id"] for e in entries]
    deletes = transport.sent("DELETE")
    assert [d.query for d in deletes] == [[("id", "in.(%s)" % ",".join(ids))]]
    assert len(ids) == 19


def test_U70_cleanup_succeeds_when_count_afterwards_is_zero(tmp_path):
    rest, transport, brain, _ = _mapped_world(tmp_path)
    ops.cleanup(tmp_path, rest)
    assert brain.rows == []
    assert transport.requests[-1].method == "HEAD"


def test_U71_cleanup_fails_naming_wipe_when_count_afterwards_is_above_zero(tmp_path):
    rest, _, _, _ = _mapped_world(tmp_path, extra=25)
    with pytest.raises(Stop) as excinfo:
        ops.cleanup(tmp_path, rest)
    assert "wipe" in str(excinfo.value)
    assert "cleanup left 25 thought(s)" in str(excinfo.value)
    assert "\n" not in str(excinfo.value)


def test_U147_cleanup_fails_when_exactly_one_row_is_left(tmp_path):
    rest, _, _, _ = _mapped_world(tmp_path, extra=1)
    with pytest.raises(Stop) as excinfo:
        ops.cleanup(tmp_path, rest)
    assert "cleanup left 1 thought(s)" in str(excinfo.value)


def test_U72_cleanup_without_a_map_fails_before_any_request(tmp_path):
    rest, transport, _ = _world()
    with pytest.raises(Stop) as excinfo:
        ops.cleanup(tmp_path, rest)
    assert "verified-map.json" in str(excinfo.value)
    assert transport.requests == []


def test_U73_wipe_shows_identifier_and_count_before_asking():
    rest, _, _ = _world(rows=5)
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
    assert "holds 5 thought(s)" in output
    assert events.index("write") < events.index("read")


def test_U74_wipe_on_count_zero_returns_without_reading_input():
    rest, transport, _ = _world(rows=0)

    def read_line():
        raise AssertionError("must not read input")

    ops.wipe(rest, read_line, lambda text: None)
    assert transport.sent("DELETE") == []


def test_U75_wipe_with_a_different_identifier_deletes_nothing_and_fails():
    rest, transport, brain = _world(rows=5)
    with pytest.raises(Stop):
        ops.wipe(rest, lambda: "some-other-project\n", lambda text: None)
    assert transport.sent("DELETE") == []
    assert len(brain.rows) == 5


def test_U76_wipe_with_a_leading_space_deletes_nothing_and_fails():
    rest, transport, brain = _world(rows=5)
    with pytest.raises(Stop):
        ops.wipe(rest, lambda: " " + IDENTIFIER + "\n", lambda text: None)
    assert transport.sent("DELETE") == []
    assert len(brain.rows) == 5


def test_U77_wipe_with_the_exact_identifier_deletes_all_then_confirms_zero():
    rest, transport, brain = _world(rows=5)
    ops.wipe(rest, lambda: IDENTIFIER + "\n", lambda text: None)
    assert [r.method for r in transport.requests] == ["HEAD", "DELETE", "HEAD"]
    assert transport.sent("DELETE")[0].query == [("id", "not.is.null")]
    assert brain.rows == []


def test_U77_wipe_confirmation_is_a_real_check_rows_left_after_the_delete_fail():
    leftover, _, _ = _world(rows=5, leave=2)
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


@pytest.mark.parametrize(
    "creds",
    [_creds(mcp_key="", service_role_key="", openrouter_key="", mcp_url=""), Credentials()],
    ids=["empty-strings", "defaults"],
)
def test_U85_unset_credentials_are_not_searched_for(tmp_path, creds):
    (tmp_path / "plain.txt").write_text("ordinary text", encoding="utf-8")
    assert ops.scan(tmp_path, creds) == []


def test_U148_wipe_fails_when_exactly_one_row_is_left_after_the_delete():
    rest, _, _ = _world(rows=5, leave=1)
    with pytest.raises(Stop) as excinfo:
        ops.wipe(rest, lambda: IDENTIFIER + "\n", lambda text: None)
    assert "wipe left 1 thought(s)" in str(excinfo.value)


def test_U149_scan_reports_a_credential_in_a_nested_file(tmp_path):
    nested = tmp_path / "sub" / "dir"
    nested.mkdir(parents=True)
    (nested / "leak.json").write_text(json.dumps({"key": env.MCP_KEY}), encoding="utf-8")
    assert ops.scan(tmp_path, _creds()) == [str(nested / "leak.json")]
