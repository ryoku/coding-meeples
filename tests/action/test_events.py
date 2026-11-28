from triage_action.events import needs_ok, outcome_from_event, pull_request_info

REPO = "acme/shop-web"


def test_pull_request_info(pr_event):
    info = pull_request_info(pr_event(labels=["b", "a"]))
    assert info.number == 7 and info.url.endswith("/pull/7")
    assert info.body == "Wrike: 123" and info.branch == "feature/x"
    assert info.base_sha == "b" * 40 and info.head_sha == "h" * 40
    assert info.labels == ("b", "a")


def test_pull_request_info_absent():
    assert pull_request_info({"action": "x"}) is None


def test_needs_ok():
    assert needs_ok('{"test": {"result": "success"}}') and needs_ok("{}")
    assert not needs_ok('{"test": {"result": "failure"}}')
    assert not needs_ok('{"t": {"result": "cancelled"}}')
    assert not needs_ok("non json")


def test_outcome_changes_requested(review_event):
    o = outcome_from_event("pull_request_review", review_event(), REPO)
    assert o == {"repo": REPO, "pr": "https://github.com/acme/shop-web/pull/7",
                 "kind": "changes_requested", "actor": "rev",
                 "occurred_at": "2026-11-28T10:00:00Z", "details": {}}


def test_outcome_review_approved_ignored(review_event):
    assert outcome_from_event("pull_request_review", review_event("approved"), REPO) is None


def test_outcome_label_too_low(labeled_event):
    o = outcome_from_event("pull_request", labeled_event(), REPO)
    assert o["kind"] == "label_too_low" and o["actor"] == "maria"
    assert o["occurred_at"] == "2026-11-28T10:00:00Z"


def test_outcome_label_too_high(labeled_event):
    o = outcome_from_event("pull_request", labeled_event("triage-too-high"), REPO)
    assert o["kind"] == "label_too_high"


def test_outcome_other_label_ignored(labeled_event):
    assert outcome_from_event("pull_request", labeled_event("triage-override"), REPO) is None


def test_outcome_merged_with_labels(closed_event):
    o = outcome_from_event("pull_request", closed_event(merged=True, labels=["triage-too-high", "bug"]), REPO)
    assert o["kind"] == "merged" and o["details"] == {"labels": ["triage-too-high"]}
    assert o["pr"].startswith("https://") and o["actor"] == "bob"
    assert o["occurred_at"] == "2026-11-28T11:00:00Z"


def test_outcome_closed_unmerged_ignored(closed_event):
    assert outcome_from_event("pull_request", closed_event(merged=False), REPO) is None


def test_outcome_missing_actor_is_none(labeled_event):
    ev = labeled_event()
    del ev["sender"]
    assert outcome_from_event("pull_request", ev, REPO)["actor"] is None


def test_outcome_unknown_event(pr_event):
    assert outcome_from_event("push", pr_event(), REPO) is None
