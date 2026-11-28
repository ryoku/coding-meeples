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


class Call:
    def __init__(self, method, url, headers, body):
        self.method, self.url, self.headers, self.body = method, url, headers, body


class FakeHttp:
    """HttpFn finto: registra le chiamate e risponde con risposte programmate."""

    def __init__(self):
        self.calls = []
        self._replies = []

    def reply(self, status, payload=None, headers=None):
        import json
        body = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
        self._replies.append((status, headers or {}, body))

    def fail(self, exc):
        self._replies.append(exc)

    def __call__(self, method, url, headers, body):
        self.calls.append(Call(method, url, headers, body))
        item = self._replies.pop(0)
        if isinstance(item, Exception):
            raise item
        return item


@pytest.fixture
def fake_http():
    return FakeHttp()


class FakeService:
    """ServiceClient finto: risponde con dati programmati e registra le chiamate."""

    def __init__(self, config, intake=None, history=(), fail_on=()):
        from triage_action.service import ServiceUnavailable

        self._unavailable = ServiceUnavailable
        self._config = config
        self._intake = intake or {"assessment": None, "current_request_hash": None}
        self._history = list(history)
        self.fail_on = set(fail_on)
        self.calls = []
        self.posted = []

    def _call(self, name, *args):
        self.calls.append((name, *args))
        if name in self.fail_on:
            raise self._unavailable(f"{name}: status 503")

    def config(self):
        self._call("config")
        return self._config

    def intake(self, story_key):
        self._call("intake", story_key)
        return self._intake

    def size_history(self, story_key, exclude_pr):
        self._call("size_history", story_key, exclude_pr)
        return self._history

    def post_assessment(self, assessment):
        self._call("post_assessment")
        self.posted.append(assessment)


class FakeGitHub:
    """GitHubClient finto: registra i commenti, oppure fallisce con GitHubError."""

    def __init__(self, fail=False):
        self.fail = fail
        self.comments = []

    def upsert_comment(self, pr_number, body):
        from triage_action.github import GitHubError

        if self.fail:
            raise GitHubError(f"POST /repos/acme/shop-web/issues/{pr_number}/comments: status 500")
        self.comments.append(body)
