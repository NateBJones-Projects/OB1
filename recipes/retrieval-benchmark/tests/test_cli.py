"""Stream P: live_run.py, the command line, over the fakes in tests/helpers."""

import io
import json

import pytest

import live_run
from tests.helpers import env
from tests.helpers.fake_brain import FakeBrain
from tests.helpers.live_world import LiveWorld as Cli
from tests.helpers.stores import drop_last_character_of_first_text


def test_U126_an_unknown_subcommand_exits_2(tmp_path):
    cli = Cli(tmp_path)

    code = cli.main(["frobnicate"])

    assert code == 2
    assert cli.transport.requests == []


@pytest.mark.parametrize(
    "flag", ["--run-dir", "--target", "--backend-revision", "--embedding-model", "--consumer-model"]
)
def test_U127_a_missing_required_run_flag_exits_2_before_any_network_call(tmp_path, flag):
    cli = Cli(tmp_path)

    code = cli.run(**{flag: None})

    assert code == 2
    assert cli.transport.requests == []
    assert not cli.run_dir.exists()


@pytest.mark.parametrize(
    "overrides, expected",
    [
        ({}, {"max_tokens": 32}),
        ({"--consumer-settings": '{"max_tokens": 8, "temperature": 0}'}, {"max_tokens": 8, "temperature": 0}),
    ],
    ids=["default", "given"],
)
def test_U129_consumer_settings_default_to_max_tokens_32_and_are_merged_into_the_request(
    tmp_path, overrides, expected
):
    cli = Cli(tmp_path)

    assert cli.run(**overrides) == 0, cli.err.getvalue()

    assert len(cli.router.calls) == 10
    for call in cli.router.calls:
        assert set(call) == {"messages", "model"} | set(expected)
        assert {name: call[name] for name in expected} == expected
    assert json.loads((cli.run_dir / "run.json").read_text(encoding="utf-8"))["consumer_settings"] == expected


@pytest.mark.parametrize("bad", ["{not json", "[1, 2]"])
def test_U128_invalid_consumer_settings_exit_2_before_any_network_call(tmp_path, bad):
    cli = Cli(tmp_path)

    code = cli.run(**{"--consumer-settings": bad})

    assert code == 2
    assert cli.transport.requests == []
    assert not cli.run_dir.exists()


@pytest.mark.parametrize(
    "overrides, expected", [({}, 60), ({"--timeout": "5"}, 5)], ids=["default", "given"]
)
def test_U130_timeout_defaults_to_60_seconds_and_reaches_every_client(tmp_path, overrides, expected):
    cli = Cli(tmp_path)

    assert cli.run(**overrides) == 0, cli.err.getvalue()

    hosts = {r.url.split("/")[2] for r in cli.transport.requests}
    assert hosts == {env.MCP_HOST, env.PROJECT_REF + ".supabase.co", "openrouter.ai"}
    assert {r.timeout for r in cli.transport.requests} == {expected}


@pytest.mark.parametrize(
    "name", ["OB1_MCP_URL", "OB1_MCP_KEY", "SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "OPENROUTER_API_KEY"]
)
def test_U131_a_missing_credential_variable_exits_1_naming_it_before_any_network_call(tmp_path, name):
    cli = Cli(tmp_path)

    code = cli.main(cli.run_args(), environ=env.environ(**{name: None}))

    assert code == 1
    lines = cli.err.getvalue().splitlines()
    assert len(lines) == 1 and name in lines[0]
    assert cli.transport.requests == []
    assert not cli.run_dir.exists()


@pytest.mark.parametrize("when", ["before loading", "after loading"])
def test_U132_a_stop_exits_1_with_exactly_one_line_on_stderr(tmp_path, when):
    if when == "before loading":
        brain = FakeBrain()
        brain.add_rows(3)
    else:
        brain = FakeBrain(store_transform=drop_last_character_of_first_text())
    cli = Cli(tmp_path, brain=brain)

    code = cli.run()

    assert code == 1
    lines = cli.err.getvalue().splitlines()
    assert len(lines) == 1 and lines[0].strip()


def test_U133_a_completed_run_prints_the_run_directory_the_headline_metrics_and_the_cleanup_reminder(tmp_path):
    cli = Cli(tmp_path)

    code = cli.run()

    assert code == 0, cli.err.getvalue()
    printed = cli.out.getvalue()
    lines = printed.splitlines()
    assert lines[:5] == [
        "Run complete: %s" % cli.run_dir,
        "  recall_at_5: 5.5/7",
        "  recall_at_10: 7/7",
        "  insufficient_evidence_accuracy: 2/3",
        "  decision_accuracy: 9/10",
    ]
    assert "live_run.py cleanup --run-dir %s" % cli.run_dir in printed
    assert cli.err.getvalue() == ""


def test_U134_no_credential_value_appears_in_stdout_or_stderr_for_any_subcommand(tmp_path):
    keyed_url = env.environ(OB1_MCP_URL=env.MCP_URL + "?key=" + env.MCP_KEY)
    outputs = []

    def check(cli, argv, expected, **kwargs):
        code = cli.main(argv, **kwargs)
        outputs.append(cli.out.getvalue() + cli.err.getvalue())
        assert code == expected, (argv, outputs[-1])

    done = Cli(tmp_path / "done")
    done.run_dir.parent.mkdir()
    check(done, done.run_args(), 0, environ=keyed_url)
    check(done, ["cleanup", "--run-dir", str(done.run_dir)], 0, environ=keyed_url)
    check(done, ["cleanup", "--run-dir", str(done.run_dir / "missing")], 1)

    occupied = FakeBrain()
    occupied.add_rows(2)
    stopped = Cli(tmp_path / "stopped", brain=occupied)
    stopped.run_dir.parent.mkdir()
    check(stopped, stopped.run_args(), 1, environ=keyed_url)
    check(stopped, ["wipe"], 1, read_line=lambda: "wrong\n")
    check(stopped, ["wipe"], 0, read_line=lambda: env.PROJECT_REF + "\n")
    check(stopped, ["wipe"], 0)

    broken = Cli(tmp_path / "broken", brain=FakeBrain(store_transform=drop_last_character_of_first_text()))
    broken.run_dir.parent.mkdir()
    check(broken, broken.run_args(), 1, environ=keyed_url)
    check(broken, ["scan", "--run-dir", str(broken.run_dir)], 0)
    (broken.run_dir / "leak.txt").write_text(env.OPENROUTER_KEY + env.MCP_KEY, encoding="utf-8")
    check(broken, ["scan", "--run-dir", str(broken.run_dir)], 1)
    assert "leak.txt" in outputs[-1]

    check(broken, broken.run_args(), 1, environ=env.environ(OPENROUTER_API_KEY=None))

    for text in outputs:
        assert [v for v in env.CREDENTIAL_VALUES if v in text] == []


def write_env_file(path, values, mode=0o600):
    path.write_text("".join(f"{name}={value}\n" for name, value in values.items()), encoding="utf-8")
    path.chmod(mode)
    return path


def test_U140_env_file_supplies_the_credentials_on_every_subcommand(tmp_path):
    cli = Cli(tmp_path)
    env_file = str(write_env_file(tmp_path / "bench.env", env.environ()))
    scan_dir = tmp_path / "empty-run"
    scan_dir.mkdir()

    codes = {
        "wipe": cli.main(["wipe", "--env-file", env_file], environ={}),
        "run": cli.main(cli.run_args() + ["--env-file", env_file], environ={}),
        "scan": cli.main(["scan", "--run-dir", str(cli.run_dir), "--env-file", env_file], environ={}),
        "cleanup": cli.main(["cleanup", "--run-dir", str(cli.run_dir), "--env-file", env_file], environ={}),
    }

    assert codes == {"wipe": 0, "run": 0, "scan": 0, "cleanup": 0}, cli.err.getvalue()


def test_U141_an_invalid_backend_revision_exits_1_before_any_network_call(tmp_path):
    cli = Cli(tmp_path)

    code = cli.main(cli.run_args(**{"--backend-revision": "ABC123"}))

    assert code == 1
    assert cli.transport.requests == []
    assert "revision" in cli.err.getvalue()
    assert len(cli.err.getvalue().strip().splitlines()) == 1


def test_U145_a_refused_env_file_exits_1_with_one_line_naming_its_mode(tmp_path):
    cli = Cli(tmp_path)
    env_file = write_env_file(tmp_path / "bench.env", env.environ(), mode=0o640)

    code = cli.main(["wipe", "--env-file", str(env_file)], environ={})

    assert code == 1
    assert cli.transport.requests == []
    message = cli.err.getvalue().strip()
    assert len(message.splitlines()) == 1
    assert "0640" in message


class HeldOutput:
    """A stdout that shows text only once flushed, as a terminal does with a line that has no newline yet."""

    def __init__(self):
        self.pending = ""
        self.shown = ""

    def write(self, text):
        self.pending += text

    def flush(self):
        self.shown += self.pending
        self.pending = ""


def test_U146_the_wipe_prompt_is_flushed_before_waiting_for_input(tmp_path):
    brain = FakeBrain()
    brain.add_rows(2)
    cli = Cli(tmp_path, brain=brain)
    out = HeldOutput()
    shown_when_asked = []

    def read_line():
        shown_when_asked.append(out.shown)
        return env.PROJECT_REF + "\n"

    code = live_run.main(
        ["wipe"], environ=env.environ(), transport=cli.transport,
        read_line=read_line, out=out, err=io.StringIO(),
    )

    assert code == 0
    assert "Type the target identifier" in shown_when_asked[0]


@pytest.mark.parametrize("name", ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY"])
@pytest.mark.parametrize("command", [["cleanup", "--run-dir", "run-1"], ["wipe"]], ids=["cleanup", "wipe"])
def test_U150_cleanup_and_wipe_exit_1_naming_a_missing_supabase_variable_before_any_network_call(
    tmp_path, command, name
):
    cli = Cli(tmp_path)
    argv = [str(tmp_path / part) if part == "run-1" else part for part in command]

    code = cli.main(argv, environ=env.environ(**{name: None}))

    assert code == 1
    assert cli.err.getvalue() == "missing environment variable: %s\n" % name
    assert cli.transport.requests == []


def test_U151_scan_prints_one_line_per_hit_naming_only_the_path(tmp_path):
    run_dir = tmp_path / "run-1"
    run_dir.mkdir()
    leak = run_dir / "leak.txt"
    leak.write_text("prefix " + env.MCP_KEY + " " + env.JWT_LIKE, encoding="utf-8")
    cli = Cli(tmp_path)

    code = cli.main(["scan", "--run-dir", str(run_dir)])

    assert code == 1
    assert cli.out.getvalue() == "credential found in: %s\n" % leak
    assert cli.err.getvalue() == ""


@pytest.mark.parametrize(
    "bad",
    [env.PROJECT_REF + ".supabase.co", "http://%s.supabase.co" % env.PROJECT_REF],
    ids=["no-scheme", "http-to-cloud"],
)
@pytest.mark.parametrize("command", ["run", "cleanup", "wipe"])
def test_U156_a_bad_supabase_url_exits_1_with_one_line_naming_it_before_any_network_call(
    tmp_path, command, bad
):
    cli = Cli(tmp_path)
    argv = {
        "run": cli.run_args(),
        "cleanup": ["cleanup", "--run-dir", str(cli.run_dir)],
        "wipe": ["wipe"],
    }[command]

    code = cli.main(argv, environ=env.environ(SUPABASE_URL=bad))

    assert code == 1
    lines = cli.err.getvalue().splitlines()
    assert len(lines) == 1 and lines[0].startswith("SUPABASE_URL: ")
    assert cli.transport.requests == []
    assert not cli.run_dir.exists()


def test_U157_scan_is_not_stopped_by_a_bad_supabase_url(tmp_path):
    run_dir = tmp_path / "run-1"
    run_dir.mkdir()
    (run_dir / "notes.txt").write_text("nothing to find here\n", encoding="utf-8")
    cli = Cli(tmp_path)

    code = cli.main(["scan", "--run-dir", str(run_dir)], environ=env.environ(SUPABASE_URL="not a url"))

    assert code == 0
    assert cli.err.getvalue() == ""
