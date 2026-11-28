import json

import pytest

from triage_action import cli

ENV = ["GITHUB_EVENT_NAME", "GITHUB_EVENT_PATH", "GITHUB_REPOSITORY", "GITHUB_API_URL",
       "GITHUB_TOKEN", "GITHUB_STEP_SUMMARY", "GITHUB_WORKSPACE", "TRIAGE_SERVICE_URL",
       "TRIAGE_API_TOKEN", "TRIAGE_NEEDS", "TRIAGE_OUT"]


@pytest.fixture(autouse=True)
def clean_env(monkeypatch):
    for name in ENV:
        monkeypatch.delenv(name, raising=False)


def _event_file(tmp_path, event):
    path = tmp_path / "event.json"
    path.write_text(json.dumps(event), encoding="utf-8")
    return str(path)


def test_cli_help_lists_subcommands(capsys):
    with pytest.raises(SystemExit) as e:
        cli.main(["--help"])
    out = capsys.readouterr().out
    assert e.value.code == 0 and "pre-merge" in out and "outcome" in out


def test_cli_outcome_missing_env_warns_exit_0(monkeypatch, capsys):
    monkeypatch.setenv("GITHUB_REPOSITORY", "acme/shop-web")
    monkeypatch.setenv("TRIAGE_SERVICE_URL", "http://secret-host.example")
    monkeypatch.setattr(cli, "run_outcome", lambda **_: pytest.fail("run_outcome chiamato"))
    assert cli.main(["outcome"]) == 0
    err = capsys.readouterr().err
    assert "TRIAGE_API_TOKEN" in err and "GITHUB_EVENT_PATH" in err
    assert "secret-host" not in err and "acme/shop-web" not in err


def test_cli_outcome_wires_env(monkeypatch, tmp_path, labeled_event):
    seen = {}

    def fake(**kwargs):
        seen.update(kwargs)
        return 0

    monkeypatch.setattr(cli, "run_outcome", fake)
    event = labeled_event()
    monkeypatch.setenv("GITHUB_EVENT_NAME", "pull_request")
    monkeypatch.setenv("GITHUB_EVENT_PATH", _event_file(tmp_path, event))
    monkeypatch.setenv("GITHUB_REPOSITORY", "acme/shop-web")
    monkeypatch.setenv("GITHUB_STEP_SUMMARY", "/tmp/s.md")
    monkeypatch.setenv("TRIAGE_SERVICE_URL", "http://svc")
    monkeypatch.setenv("TRIAGE_API_TOKEN", "tok")
    assert cli.main(["outcome"]) == 0
    assert seen["event_name"] == "pull_request" and seen["event"] == event
    assert seen["repo"] == "acme/shop-web" and seen["summary_path"] == "/tmp/s.md"
    assert seen["service"] is not None


def test_cli_pre_merge_wires_env(monkeypatch, tmp_path, pr_event):
    seen = {}

    def fake(**kwargs):
        seen.update(kwargs)
        return 0

    monkeypatch.setattr(cli, "run_pre_merge", fake)
    event = pr_event()
    monkeypatch.setenv("GITHUB_EVENT_PATH", _event_file(tmp_path, event))
    monkeypatch.setenv("GITHUB_REPOSITORY", "acme/shop-web")
    monkeypatch.setenv("GITHUB_WORKSPACE", str(tmp_path))
    monkeypatch.setenv("GITHUB_TOKEN", "gh")
    monkeypatch.setenv("TRIAGE_SERVICE_URL", "http://svc")
    monkeypatch.setenv("TRIAGE_API_TOKEN", "tok")
    monkeypatch.setenv("TRIAGE_NEEDS", '{"test": {"result": "success"}}')
    monkeypatch.setenv("TRIAGE_OUT", "out.json")
    assert cli.main(["pre-merge"]) == 0
    assert seen["event"] == event and seen["repo"] == "acme/shop-web"
    assert str(seen["repo_dir"]) == str(tmp_path)
    assert seen["needs_json"] == '{"test": {"result": "success"}}'
    assert seen["service"] is not None and str(seen["out_path"]) == "out.json"


def test_cli_pre_merge_without_service_env_scans_secrets(monkeypatch, tmp_path, pr_event):
    seen = {}
    monkeypatch.setattr(cli, "run_pre_merge", lambda **kw: seen.update(kw) or 0)
    monkeypatch.setenv("GITHUB_EVENT_PATH", _event_file(tmp_path, pr_event()))
    monkeypatch.setenv("GITHUB_REPOSITORY", "acme/shop-web")
    assert cli.main(["pre-merge"]) == 0
    assert seen["service"] is None
    assert seen["needs_json"] == "{}" and str(seen["out_path"]) == "triage-assessment.json"
    assert str(seen["repo_dir"]) == "."


def test_cli_empty_env_uses_defaults(monkeypatch, tmp_path, pr_event):
    seen = {}
    monkeypatch.setattr(cli, "run_pre_merge", lambda **kw: seen.update(kw) or 0)
    monkeypatch.setenv("GITHUB_EVENT_PATH", _event_file(tmp_path, pr_event()))
    monkeypatch.setenv("GITHUB_REPOSITORY", "acme/shop-web")
    for name in ("GITHUB_API_URL", "GITHUB_WORKSPACE", "TRIAGE_NEEDS", "TRIAGE_OUT",
                 "GITHUB_STEP_SUMMARY"):
        monkeypatch.setenv(name, "")
    assert cli.main(["pre-merge"]) == 0
    assert seen["needs_json"] == "{}" and str(seen["out_path"]) == "triage-assessment.json"
    assert str(seen["repo_dir"]) == "." and seen["summary_path"] is None
    assert repr(seen["github"]) == "GitHubClient('https://api.github.com', 'acme/shop-web')"


def test_cli_pre_merge_unreadable_event_exit_1(monkeypatch, tmp_path, capsys):
    monkeypatch.setenv("GITHUB_EVENT_PATH", str(tmp_path / "missing.json"))
    monkeypatch.setenv("GITHUB_REPOSITORY", "acme/shop-web")
    assert cli.main(["pre-merge"]) == 1
    assert "GITHUB_EVENT_PATH" in capsys.readouterr().err
