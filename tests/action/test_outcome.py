from tests.action.conftest import PR_URL
from triage_action.outcome import run_outcome
from triage_action.service import ServiceUnavailable


class OutcomeService:
    def __init__(self, result=True, fail=False):
        self.result, self.fail, self.posted = result, fail, []

    def post_outcome(self, outcome):
        self.posted.append(outcome)
        if self.fail:
            raise ServiceUnavailable("POST /api/v1/outcomes: status 503")
        return self.result


def _run(tmp_path, service, name, event):
    summary = tmp_path / "summary.md"
    code = run_outcome(event_name=name, event=event, repo="acme/shop-web", service=service,
                       summary_path=str(summary))
    return code, summary.read_text(encoding="utf-8")


def test_run_outcome_posts_with_story_key(tmp_path, labeled_event):
    service = OutcomeService()
    code, summary = _run(tmp_path, service, "pull_request", labeled_event("triage-too-high"))
    assert code == 0
    assert service.posted == [{
        "repo": "acme/shop-web", "pr": PR_URL, "kind": "label_too_high", "actor": "maria",
        "occurred_at": "2026-11-28T10:00:00Z", "details": {}, "story_key": "123"}]
    assert "registrato: label_too_high" in summary


def test_run_outcome_duplicate(tmp_path, labeled_event):
    code, summary = _run(tmp_path, OutcomeService(result=False), "pull_request", labeled_event())
    assert code == 0 and "già registrato" in summary


def test_run_outcome_unlinked_skipped(tmp_path, labeled_event):
    event = labeled_event()
    event["pull_request"]["body"] = "niente"
    service = OutcomeService()
    code, summary = _run(tmp_path, service, "pull_request", event)
    assert code == 0 and service.posted == []
    assert "PR non collegata a una storia: fuori perimetro" in summary


def test_run_outcome_irrelevant_event_skipped(tmp_path, pr_event):
    service = OutcomeService()
    code, summary = _run(tmp_path, service, "pull_request", pr_event())
    assert code == 0 and service.posted == []
    assert "nessun esito da registrare" in summary


def test_run_outcome_service_down_exit_0(tmp_path, labeled_event):
    code, summary = _run(tmp_path, OutcomeService(fail=True), "pull_request", labeled_event())
    assert code == 0
    assert "status 503" in summary


def test_run_outcome_non_dict_event_skipped(tmp_path):
    service = OutcomeService()
    code, summary = _run(tmp_path, service, "pull_request", ["non", "un", "dict"])
    assert code == 0 and service.posted == []
    assert "evento non valido" in summary


def test_run_outcome_unexpected_error_exit_0(tmp_path, labeled_event, capsys):
    event = labeled_event()
    event["pull_request"]["head"] = None  # payload malformato: il glue va in errore
    service = OutcomeService()
    code, summary = _run(tmp_path, service, "pull_request", event)
    assert code == 0 and service.posted == []
    assert "errore imprevisto" in summary and "TypeError" in summary
    assert "TypeError" in capsys.readouterr().err
