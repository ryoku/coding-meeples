"""Lettura dei payload degli eventi GitHub (funzioni pure, nessun I/O)."""

from __future__ import annotations

import json
from dataclasses import dataclass

_LABEL_KINDS = {"triage-too-high": "label_too_high", "triage-too-low": "label_too_low"}


@dataclass(frozen=True)
class PullRequestInfo:
    number: int
    url: str
    body: str | None
    branch: str
    base_sha: str
    head_sha: str
    labels: tuple[str, ...]


def pull_request_info(event: dict) -> PullRequestInfo | None:
    pr = event.get("pull_request")
    if not pr:
        return None
    return PullRequestInfo(
        number=pr["number"],
        url=pr["html_url"],
        body=pr.get("body"),
        branch=pr["head"]["ref"],
        base_sha=pr["base"]["sha"],
        head_sha=pr["head"]["sha"],
        labels=tuple(label["name"] for label in pr.get("labels") or []),
    )


def needs_ok(needs_json: str) -> bool:
    """True se ogni job in `needs` è terminato con `success`."""
    try:
        needs = json.loads(needs_json)
    except ValueError:
        return False
    if not isinstance(needs, dict):
        return False
    return all(isinstance(j, dict) and j.get("result") == "success" for j in needs.values())


def _login(user: dict | None) -> str | None:
    return (user or {}).get("login")


def outcome_from_event(event_name: str, event: dict, repo: str) -> dict | None:
    """Body per POST /api/v1/outcomes, senza `story_key`; None se non rilevante."""
    pr = event.get("pull_request")
    if not pr:
        return None
    base = {"repo": repo, "pr": pr["html_url"], "details": {}}
    action = event.get("action")
    if event_name == "pull_request_review":
        review = event.get("review") or {}
        if action == "submitted" and review.get("state") == "changes_requested":
            return {**base, "kind": "changes_requested", "actor": _login(review.get("user")),
                    "occurred_at": review.get("submitted_at")}
    elif event_name == "pull_request":
        if action == "labeled":
            kind = _LABEL_KINDS.get((event.get("label") or {}).get("name"))
            if kind:
                return {**base, "kind": kind, "actor": _login(event.get("sender")),
                        "occurred_at": pr.get("updated_at")}
        elif action == "closed" and pr.get("merged") is True:
            labels = [la["name"] for la in pr.get("labels") or [] if la["name"] in _LABEL_KINDS]
            return {**base, "kind": "merged", "actor": _login(pr.get("merged_by")),
                    "occurred_at": pr.get("merged_at"), "details": {"labels": labels}}
    return None
