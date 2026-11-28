import pytest

PR_URL = "https://github.com/acme/shop-web/pull/7"


def _pr(**over):
    pr = {
        "number": 7,
        "html_url": PR_URL,
        "body": "Wrike: 123",
        "head": {"ref": "feature/x", "sha": "h" * 40},
        "base": {"sha": "b" * 40},
        "labels": [],
        "updated_at": "2026-11-28T10:00:00Z",
    }
    pr.update(over)
    return pr


@pytest.fixture
def pr_event():
    def make(labels=(), **over):
        return {"action": "opened",
                "pull_request": _pr(labels=[{"name": n} for n in labels], **over)}
    return make


@pytest.fixture
def review_event():
    def make(state="changes_requested", login="rev"):
        return {"action": "submitted", "pull_request": _pr(),
                "review": {"state": state, "user": {"login": login},
                           "submitted_at": "2026-11-28T10:00:00Z"}}
    return make


@pytest.fixture
def labeled_event():
    def make(label="triage-too-low", sender="maria"):
        return {"action": "labeled", "pull_request": _pr(),
                "label": {"name": label}, "sender": {"login": sender}}
    return make


@pytest.fixture
def closed_event():
    def make(merged=True, labels=()):
        return {"action": "closed", "sender": {"login": "maria"},
                "pull_request": _pr(
                    merged=merged,
                    merged_at="2026-11-28T11:00:00Z" if merged else None,
                    merged_by={"login": "bob"} if merged else None,
                    labels=[{"name": n} for n in labels])}
    return make
