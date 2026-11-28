import json
from pathlib import Path

import pytest
import yaml

from tests.action.conftest import PR_URL, FakeGitHub, FakeService
from tests.helpers import intake_assessment
from triage_action.github import MARKER
from triage_action.pre_merge import run_pre_merge
from triage_action.service import ServiceClient

CONFIG = Path(__file__).resolve().parents[2] / "config"
REQUEST_HASH = "sha256:" + "a" * 64
OK_NEEDS = json.dumps({"test": {"result": "success"}})
LEAK = [{"File": "apps/storefront/a.ts", "StartLine": 2, "RuleID": "generic-api-key"}]


def _config():
    load = lambda name: yaml.safe_load((CONFIG / name).read_text(encoding="utf-8"))  # noqa: E731
    return {"version": "config@a1b2c3d4e5f6", "catalog": load("catalog.example.yaml"),
            "policy": load("policy.example.yaml")}


def _intake(current=REQUEST_HASH):
    a = intake_assessment(artifact_versions={"request": REQUEST_HASH})
    return {"assessment": a.model_dump(mode="json"), "current_request_hash": current}


@pytest.fixture
def gitleaks(monkeypatch):
    def use(result):
        def runner(*_):
            if isinstance(result, Exception):
                raise result
            return result
        monkeypatch.setattr("triage.validators.secrets.run_gitleaks", runner)
    use([])
    return use


@pytest.fixture
def job(git_repo, pr_event, tmp_path, gitleaks):
    git_repo.write("apps/storefront/a.ts", "a\n")
    base = git_repo.commit("b")
    git_repo.write("apps/storefront/a.ts", "a\nb\n")
    head = git_repo.commit("h")

    class Job:
        service = FakeService(_config(), _intake(), history=[
            {"lines": 10, "files": 1, "top_dirs": ["apps"]}])
        github = FakeGitHub()
        summary = tmp_path / "summary.md"
        out = tmp_path / "scheda.json"

        def run(self, *, body="Wrike: 123", needs=OK_NEEDS, event=None, **over):
            if event is None:
                event = pr_event(body=body, base={"sha": base}, head={"ref": "feature/x", "sha": head})
            kwargs = dict(event=event, repo="acme/shop-web", repo_dir=git_repo.root,
                          needs_json=needs, service=self.service, github=self.github,
                          summary_path=str(self.summary), out_path=self.out)
            kwargs.update(over)
            return run_pre_merge(**kwargs)

        def summary_text(self):
            return self.summary.read_text(encoding="utf-8")

        def scheda(self):
            return json.loads(self.out.read_text(encoding="utf-8"))

    return Job()


def test_pre_merge_no_pull_request(job):
    assert job.run(event={"ref": "refs/heads/main"}) == 0
    assert "nessuna PR: nulla da valutare" in job.summary_text()
    assert job.service.calls == [] and job.github.comments == []


def test_pre_merge_unlinked_no_comment(job):
    assert job.run(body="niente link") == 0
    assert "fuori perimetro" in job.summary_text()
    assert job.service.calls == [] and job.github.comments == []


def test_pre_merge_normal_saves_and_comments(job):
    code = job.run()
    assert code == 0 and job.service.posted[0]["checkpoint"] == "pre_merge"
    posted = job.service.posted[0]
    assert posted["pr"] == PR_URL and posted["story_key"] == "123"
    assert posted["policy_version"] == "config@a1b2c3d4e5f6" and posted["tier"] == 0
    assert posted["intake_assessment_id"] and posted["size"]["lines"] == 1
    assert job.scheda() == posted
    comment = job.github.comments[0]
    assert comment.startswith(MARKER) and "tier 0 · storia 123 · config@a1b2c3d4e5f6" in comment
    assert "tier" in job.summary_text() and "non è stata registrata" not in comment


def test_pre_merge_passes_exclude_pr_and_request_hash(job):
    job.run()
    assert ("intake", "123") in job.service.calls
    assert ("size_history", "123", PR_URL) in job.service.calls
    rules = {f["rule"] for f in job.scheda()["findings"]}
    assert not any(r.startswith("C1") for r in rules)


def test_pre_merge_without_intake_or_hash(job):
    job.service._intake = {"assessment": None, "current_request_hash": None}
    assert job.run() == 0
    scheda = job.scheda()
    assert scheda["tier"] == 2 and "C1.intake" in {f["rule"] for f in scheda["findings"]}


def test_pre_merge_secret_found_exits_1(job, gitleaks):
    gitleaks(LEAK)
    assert job.run() == 1
    assert "- V6.secret: `apps/storefront/a.ts:2 generic-api-key`" in job.github.comments[0]
    assert job.service.posted[0]["controls"]["blocked"] is True


def test_pre_merge_service_401_is_unavailable(job, fake_http):
    fake_http.reply(401, {"detail": "no"})
    service = ServiceClient("https://triage.example.com", "s3cr3t-token", http=fake_http)
    assert job.run(service=service) == 0
    comment = job.github.comments[0]
    assert comment.startswith(MARKER) and "Triage non disponibile" in comment
    assert "Nessun segreto trovato." in comment
    summary = job.summary_text()
    assert "Triage non disponibile" in summary and "status 401" in summary
    assert "s3cr3t-token" not in summary + comment
    assert job.scheda() == {"findings": [], "blocked": False}


@pytest.mark.parametrize("failing", ["intake", "size_history"])
def test_pre_merge_service_fails_later_is_unavailable(job, failing):
    job.service.fail_on = {failing}
    assert job.run() == 0
    assert "Triage non disponibile" in job.github.comments[0] and job.service.posted == []


def test_pre_merge_no_service_is_unavailable(job):
    assert job.run(service=None) == 0
    assert "Triage non disponibile" in job.github.comments[0]


def test_pre_merge_service_down_secrets_scan_fails_blocks(job, gitleaks):
    job.service.fail_on = {"config"}
    gitleaks(RuntimeError("gitleaks non trovato"))
    assert job.run() == 1
    assert "V6.scan_failed" in job.github.comments[0]
    assert job.scheda()["blocked"] is True


def test_pre_merge_ci_red_runs_only_secrets(job):
    needs = json.dumps({"test": {"result": "failure"}})
    assert job.run(needs=needs) == 0
    assert job.service.calls == [] and job.github.comments == []
    assert "CI non verde" in job.summary_text()
    assert job.scheda() == {"findings": [], "blocked": False}


def test_pre_merge_ci_red_with_secret_comments_and_blocks(job, gitleaks):
    gitleaks(LEAK)
    assert job.run(needs="{}not json") == 1
    assert job.service.calls == [] and "V6.secret" in job.github.comments[0]


def test_pre_merge_post_fails_comment_says_not_saved(job):
    job.service.fail_on = {"post_assessment"}
    assert job.run() == 0
    assert "La scheda non è stata registrata nel servizio." in job.github.comments[0]
    assert job.scheda()["checkpoint"] == "pre_merge"


def test_pre_merge_github_error_does_not_fail_job(job, capsys):
    job.github.fail = True
    assert job.run() == 0
    assert "status 500" in capsys.readouterr().err


def test_pre_merge_github_error_keeps_secret_block(job, gitleaks):
    gitleaks(LEAK)
    job.github.fail = True
    assert job.run() == 1


def test_pre_merge_summary_error_does_not_fail_job(job, capsys, tmp_path):
    assert job.run(summary_path=str(tmp_path / "manca" / "summary.md")) == 0
    assert "riepilogo" in capsys.readouterr().err and job.github.comments


def test_pre_merge_multiple_stories(job):
    assert job.run(body="Wrike: 123\nanche https://www.wrike.com/open.htm?id=456") == 0
    scheda = job.scheda()
    assert scheda["story_key"] == "123" and scheda["tier"] == 2
    assert "C0.multiple_stories" in {f["rule"] for f in scheda["findings"]}
    assert "storia 123" in job.github.comments[0]


def test_pre_merge_invalid_service_config_falls_back_to_secrets(job):
    job.service._config = {**_config(), "policy": {"mode": "boh"}}
    assert job.run() == 0
    assert "Triage non disponibile" in job.github.comments[0] and job.service.posted == []
    assert job.scheda() == {"findings": [], "blocked": False}


@pytest.mark.parametrize("part, value", [
    ("config", []),
    ("config", {"catalog": {}, "policy": {}}),  # manca "version"
    ("config", {"version": "config@a1b2c3d4e5f6", "policy": {}}),  # manca "catalog"
    ("config", {"version": "config@a1b2c3d4e5f6", "catalog": {}}),  # manca "policy"
    ("config", {"version": 3, "catalog": {}, "policy": {}}),
    ("intake", ["non", "un", "dict"]),
    ("history", {"lines": 1}),
])
def test_pre_merge_malformed_service_payload_falls_back_to_secrets(job, part, value):
    setattr(job.service, f"_{part}", value)
    assert job.run() == 0
    comment = job.github.comments[0]
    assert "Triage non disponibile (risposta del servizio non valida)" in comment
    assert "Nessun segreto trovato." in comment and job.service.posted == []
    assert job.scheda() == {"findings": [], "blocked": False}


def test_pre_merge_malformed_service_payload_with_secret_blocks(job, gitleaks):
    gitleaks(LEAK)
    job.service._config = []
    assert job.run() == 1
    assert "V6.secret" in job.github.comments[0]


def test_pre_merge_unexpected_error_before_scan_is_1(job, monkeypatch):
    def boom(*_):
        raise RuntimeError("collegamento rotto")
    monkeypatch.setattr("triage_action.pre_merge.linked_stories", boom)
    assert job.run() == 1
    assert "RuntimeError: collegamento rotto" in job.summary_text()


def _enforce(job):
    job.service._config = {**_config(), "policy": {**_config()["policy"], "mode": "enforce"}}
    job.service._intake = {"assessment": None, "current_request_hash": None}  # C1 → tier 2


def test_pre_merge_enforce_tier_2_does_not_fail_job(job):
    _enforce(job)
    assert job.run() == 0
    scheda = job.scheda()
    assert scheda["mode"] == "enforce" and scheda["tier"] == 2 and scheda["controls"]["blocked"]
    comment = job.github.comments[0]
    assert "Triage pre-merge (enforce): tier 2" in comment and "In shadow" not in comment


def test_pre_merge_enforce_secret_fails_job(job, gitleaks):
    _enforce(job)
    gitleaks(LEAK)
    assert job.run() == 1


def test_pre_merge_enforce_unexpected_error_after_scan_stays_green(job, monkeypatch):
    _enforce(job)
    monkeypatch.setattr("triage_action.pre_merge.render_assessment",
                        lambda *_: (_ for _ in ()).throw(RuntimeError("rendering rotto")))
    assert job.run() == 0


def test_pre_merge_unexpected_error_after_scan_keeps_code(job, monkeypatch):
    def boom(*_):
        raise RuntimeError("rendering rotto")
    monkeypatch.setattr("triage_action.pre_merge.render_assessment", boom)
    assert job.run() == 0
    assert "rendering rotto" in job.summary_text()
