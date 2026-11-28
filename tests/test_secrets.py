import shutil

import pytest

from tests.helpers import cs, fc, finding, rules, run_pm
from triage.engine import assess
from triage.validators.pre_merge import pre_merge_validators
from triage.validators.secrets import run_gitleaks, scan_secrets

LEAK = {"File": "apps/storefront/config.txt", "StartLine": 3, "RuleID": "generic-api-key", "Secret": "REDACTED"}
KW = dict(policy_version="p", catalog_version="c")


def test_finding_blocks_even_in_shadow(pre_ctx_git):
    a = assess(pre_ctx_git, pre_merge_validators(gitleaks_runner=lambda *_: [LEAK]), **KW)
    f = finding(a, "V6.secret")
    assert f.always_block and f.evidence == ["apps/storefront/config.txt:3 generic-api-key"]
    assert a.mode == "shadow" and a.controls.blocked and not a.controls.override_allowed


def test_runner_failure_is_fail_closed(pre_ctx_git):
    def boom(*_):
        raise RuntimeError("gitleaks non trovato")

    a = assess(pre_ctx_git, pre_merge_validators(gitleaks_runner=boom), **KW)
    assert a.tier == 2 and "V6.scan_failed" in rules(a) and not a.errors
    assert a.controls.blocked and not a.controls.override_allowed


def test_missing_refs_blocks(pre_ctx_git):
    pre_ctx_git.repo_dir = None
    a = run_pm(pre_ctx_git)
    assert "V6.scan_failed" in rules(a) and a.controls.blocked


def test_secrets_runner_failure_blocks(tmp_path):
    def boom(*_):
        raise RuntimeError("gitleaks non trovato")

    f = scan_secrets(tmp_path, "base", "head", cs(), runner=boom)
    assert [x.rule for x in f] == ["V6.scan_failed"]
    assert f[0].always_block and "gitleaks non trovato" in f[0].evidence[0]


def test_secrets_missing_refs_blocks():
    f = scan_secrets(None, None, None, cs())
    assert f[0].rule == "V6.scan_failed" and f[0].always_block


def test_scan_failure_keeps_tamper_findings():
    ch = cs(fc(".gitleaks.toml"))
    assert [x.rule for x in scan_secrets(None, None, None, ch)] == ["V6.scan_failed", "V6.scanner_tamper"]


@pytest.mark.gitleaks
@pytest.mark.skipif(shutil.which("gitleaks") is None, reason="gitleaks non installato")
def test_real_gitleaks_finds_aws_key(git_repo):
    git_repo.write("a.txt", "a\n")
    base = git_repo.commit("b")
    # Chiave inventata, composta a runtime: gitleaks ignora i valori che finiscono in
    # "EXAMPLE" (come la chiave d'esempio della documentazione AWS).
    fake_key = "AKIA" + "Z7KQ3XLMWB4RTN6P"
    git_repo.write("conf.py", f'AWS_KEY = "{fake_key}"\n')
    head = git_repo.commit("h")
    assert run_gitleaks(git_repo.root, base, head)


def test_inline_allow_marker_is_flagged(pre_ctx):
    ch = cs(fc("apps/storefront/a.ts", lines=("const k = 'x' // gitleaks:allow",)))
    f = finding(run_pm(pre_ctx(ch)), "V6.scanner_tamper")
    assert f.always_block and f.tier == 2


@pytest.mark.parametrize("path", [".gitleaks.toml", "apps/storefront/.gitleaksignore"])
def test_scanner_config_changes_are_flagged(pre_ctx, path):
    assert "V6.scanner_tamper" in rules(run_pm(pre_ctx(cs(fc(path)))))
