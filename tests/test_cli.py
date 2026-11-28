import json
from pathlib import Path

from triage.cli import main

FIX = Path(__file__).parent / "fixtures"


def intake_args(request, catalog_path, policy_path):
    return ["intake", "--request", str(request), "--catalog", str(catalog_path),
            "--policy", str(policy_path), "--config-version", "abc"]


def test_intake_ok(capsys, catalog_path, policy_path):
    rc = main(intake_args(FIX / "request_ok.json", catalog_path, policy_path))
    out = json.loads(capsys.readouterr().out)
    assert rc == 0 and out["status"] == "eligible"
    assert out["policy_version"] == "abc" and out["checkpoint"] == "intake"


def test_intake_incomplete(capsys, catalog_path, policy_path):
    main(intake_args(FIX / "request_incomplete.json", catalog_path, policy_path))
    assert json.loads(capsys.readouterr().out)["status"] == "needs_info"


def test_bad_policy_exit_2(capsys, tmp_path, catalog_path):
    bad = tmp_path / "p.yaml"
    bad.write_text("mode: [")
    rc = main(intake_args(FIX / "request_ok.json", catalog_path, bad))
    captured = capsys.readouterr()
    assert rc == 2 and captured.out == "" and "p.yaml" in captured.err


def test_intake_out_file(capsys, tmp_path, catalog_path, policy_path):
    out = tmp_path / "scheda.json"
    main(intake_args(FIX / "request_ok.json", catalog_path, policy_path) + ["--out", str(out)])
    assert json.loads(out.read_text())["status"] == "eligible"


def _intake_json(catalog_path, policy_path, capsys, tmp_path, request="request_ok.json"):
    main(intake_args(FIX / request, catalog_path, policy_path))
    p = tmp_path / "i.json"
    p.write_text(capsys.readouterr().out)
    return p


def _pre_merge_args(git_repo, base, head, catalog_path, policy_path, intake=None,
                    current_request_hash=None):
    args = ["pre-merge", "--repo-dir", str(git_repo.root), "--base", base, "--head", head,
            "--repo", "acme/shop-web", "--story-key", "123", "--catalog", str(catalog_path),
            "--policy", str(policy_path), "--config-version", "abc"]
    args += ["--intake", str(intake)] if intake else []
    args += ["--current-request-hash", current_request_hash] if current_request_hash else []
    return args


def test_pre_merge_end_to_end(capsys, git_repo, catalog_path, policy_path, tmp_path, monkeypatch):
    monkeypatch.setattr("triage.validators.secrets.run_gitleaks", lambda *_: [])
    intake = _intake_json(catalog_path, policy_path, capsys, tmp_path)
    git_repo.write("apps/storefront/a.ts", "a\n")
    base = git_repo.commit("b")
    git_repo.write("apps/storefront/a.ts", "a\nb\n")
    head = git_repo.commit("h")
    current = json.loads(intake.read_text())["artifact_versions"]["request"]
    rc = main(_pre_merge_args(git_repo, base, head, catalog_path, policy_path, intake, current))
    out = json.loads(capsys.readouterr().out)
    assert rc == 0 and out["tier"] == 0 and out["size"]["lines"] == 1
    assert out["intake_assessment_id"] and out["checkpoint"] == "pre_merge"


def test_pre_merge_without_request_hash_is_tier_2(capsys, git_repo, catalog_path, policy_path, tmp_path, monkeypatch):
    monkeypatch.setattr("triage.validators.secrets.run_gitleaks", lambda *_: [])
    intake = _intake_json(catalog_path, policy_path, capsys, tmp_path)
    git_repo.write("apps/storefront/a.ts", "a\n")
    base = git_repo.commit("b")
    git_repo.write("apps/storefront/a.ts", "a\nb\n")
    head = git_repo.commit("h")
    main(_pre_merge_args(git_repo, base, head, catalog_path, policy_path, intake))
    out = json.loads(capsys.readouterr().out)
    assert out["tier"] == 2 and "C1.request_version" in {f["rule"] for f in out["findings"]}


def test_pre_merge_bad_ref_is_fail_closed(capsys, git_repo, catalog_path, policy_path, monkeypatch):
    monkeypatch.setattr("triage.validators.secrets.run_gitleaks", lambda *_: [])
    git_repo.write("a", "a\n")
    git_repo.commit("b")
    rc = main(_pre_merge_args(git_repo, "nope", "HEAD", catalog_path, policy_path))
    out = json.loads(capsys.readouterr().out)
    assert rc == 1 and out["tier"] == 2 and any(e.startswith("diff: GitError") for e in out["errors"])
    assert "V6.scan_failed" in {f["rule"] for f in out["findings"]}


def test_pre_merge_secret_exits_1(capsys, git_repo, catalog_path, policy_path, tmp_path, monkeypatch):
    leak = [{"File": "a.ts", "StartLine": 1, "RuleID": "k", "Secret": "x"}]
    monkeypatch.setattr("triage.validators.secrets.run_gitleaks", lambda *_: leak)
    intake = _intake_json(catalog_path, policy_path, capsys, tmp_path)
    git_repo.write("apps/storefront/a.ts", "a\n")
    base = git_repo.commit("b")
    git_repo.write("apps/storefront/a.ts", "a\nb\n")
    head = git_repo.commit("h")
    rc = main(_pre_merge_args(git_repo, base, head, catalog_path, policy_path, intake))
    assert rc == 1 and json.loads(capsys.readouterr().out)["controls"]["blocked"] is True


def test_pre_merge_unreadable_intake_is_fail_closed(capsys, git_repo, catalog_path, policy_path, tmp_path, monkeypatch):
    monkeypatch.setattr("triage.validators.secrets.run_gitleaks", lambda *_: [])
    bad = tmp_path / "i.json"
    bad.write_text("{non json")
    git_repo.write("a", "a\n")
    base = git_repo.commit("b")
    git_repo.write("a", "a\nb\n")
    head = git_repo.commit("h")
    main(_pre_merge_args(git_repo, base, head, catalog_path, policy_path, bad))
    out = json.loads(capsys.readouterr().out)
    assert out["tier"] == 2 and any(e.startswith("intake:") for e in out["errors"])


def test_pre_merge_option_like_base_is_fail_closed(capsys, git_repo, catalog_path, policy_path, monkeypatch):
    monkeypatch.setattr("triage.validators.secrets.run_gitleaks", lambda *_: [])
    git_repo.write("a", "a\n")
    git_repo.commit("b")
    args = _pre_merge_args(git_repo, "X", "HEAD", catalog_path, policy_path)
    args[args.index("X") - 1:args.index("X") + 1] = ["--base=--output=pwned"]
    main(args)
    out = json.loads(capsys.readouterr().out)
    assert out["tier"] == 2 and any(e.startswith("diff: GitError") for e in out["errors"])
    assert not any(p.name.startswith("pwned") for p in git_repo.root.iterdir())


def _secrets_args(git_repo, base, head, *extra):
    return ["secrets", "--repo-dir", str(git_repo.root), "--base", base, "--head", head, *extra]


def _two_commits(git_repo):
    git_repo.write("a.txt", "a\n")
    base = git_repo.commit("b")
    git_repo.write("a.txt", "a\nb\n")
    return base, git_repo.commit("h")


def test_cli_secrets_clean_exit_0(capsys, git_repo, tmp_path, monkeypatch):
    monkeypatch.setattr("triage.validators.secrets.run_gitleaks", lambda *_: [])
    base, head = _two_commits(git_repo)
    out = tmp_path / "s.json"
    rc = main(_secrets_args(git_repo, base, head, "--out", str(out)))
    printed = json.loads(capsys.readouterr().out)
    assert rc == 0 and printed == {"findings": [], "blocked": False}
    assert json.loads(out.read_text()) == printed


def test_cli_secrets_found_exit_1(capsys, git_repo, monkeypatch):
    leak = [{"File": "a.txt", "StartLine": 2, "RuleID": "k", "Secret": "x"}]
    monkeypatch.setattr("triage.validators.secrets.run_gitleaks", lambda *_: leak)
    base, head = _two_commits(git_repo)
    rc = main(_secrets_args(git_repo, base, head))
    out = json.loads(capsys.readouterr().out)
    assert rc == 1 and out["blocked"] is True and out["findings"][0]["rule"] == "V6.secret"


def test_cli_secrets_bad_ref_exit_1(capsys, git_repo, monkeypatch):
    monkeypatch.setattr("triage.validators.secrets.run_gitleaks", lambda *_: [])
    base, _ = _two_commits(git_repo)
    rc = main(_secrets_args(git_repo, base, "nope"))
    out = json.loads(capsys.readouterr().out)
    assert rc == 1 and out["blocked"] is True and out["findings"][0]["rule"] == "V6.scan_failed"


def test_cli_secrets_nonexistent_repo_dir_is_fail_closed(capsys, tmp_path):
    rc = main(["secrets", "--repo-dir", str(tmp_path / "missing"), "--base", "a", "--head", "b"])
    out = json.loads(capsys.readouterr().out)
    assert rc == 1 and out["blocked"] is True and out["findings"][0]["rule"] == "V6.scan_failed"


def test_cli_secrets_out_write_failure_exits_1(capsys, git_repo, tmp_path, monkeypatch):
    monkeypatch.setattr("triage.validators.secrets.run_gitleaks", lambda *_: [])
    base, head = _two_commits(git_repo)
    rc = main(_secrets_args(git_repo, base, head, "--out", str(tmp_path / "no" / "dir" / "s.json")))
    captured = capsys.readouterr()
    assert rc == 1 and json.loads(captured.out)["blocked"] is False and "scrittura" in captured.err


def test_cli_linked_story_repeated(capsys, git_repo, catalog_path, policy_path, tmp_path, monkeypatch):
    monkeypatch.setattr("triage.validators.secrets.run_gitleaks", lambda *_: [])
    intake = _intake_json(catalog_path, policy_path, capsys, tmp_path)
    git_repo.write("apps/storefront/a.ts", "a\n")
    base = git_repo.commit("b")
    git_repo.write("apps/storefront/a.ts", "a\nb\n")
    head = git_repo.commit("h")
    args = _pre_merge_args(git_repo, base, head, catalog_path, policy_path, intake)
    main(args + ["--linked-story", "123", "--linked-story", "456"])
    out = json.loads(capsys.readouterr().out)
    c0 = next(f for f in out["findings"] if f["rule"] == "C0.multiple_stories")
    assert c0["tier"] == 2 and c0["evidence"] == ["PR collegata a più storie: 123, 456"]


def test_cli_without_linked_story_has_no_c0(capsys, git_repo, catalog_path, policy_path, tmp_path, monkeypatch):
    monkeypatch.setattr("triage.validators.secrets.run_gitleaks", lambda *_: [])
    intake = _intake_json(catalog_path, policy_path, capsys, tmp_path)
    git_repo.write("apps/storefront/a.ts", "a\n")
    base = git_repo.commit("b")
    git_repo.write("apps/storefront/a.ts", "a\nb\n")
    head = git_repo.commit("h")
    main(_pre_merge_args(git_repo, base, head, catalog_path, policy_path, intake))
    out = json.loads(capsys.readouterr().out)
    assert all(f["rule"] != "C0.multiple_stories" for f in out["findings"])
