"""Funzioni di supporto condivise dai test (le fixture stanno in conftest.py)."""

from datetime import datetime, timezone

from triage.models import Request, SourceRef

NOW = datetime(2026, 11, 24, 10, 0, tzinfo=timezone.utc)


def good_request(**over) -> Request:
    data = dict(
        key="123",
        title="Mostrare la data di consegna",
        component="storefront-ui",
        estimate=2,
        type="feature",
        context="Perché serve",
        expected_behavior="Compare la data",
        acceptance_criteria=["Dato X quando Y allora Z", "Dato A quando B allora C"],
        source=SourceRef(tracker="wrike", task_id="IEA1", url="https://w/1", fetched_at=NOW),
    )
    data.update(over)
    return Request(**data)


def rules(a) -> set[str]:
    return {f.rule for f in a.findings}


def finding(a, rule):
    return next(f for f in a.findings if f.rule == rule)


def fc(path, old_path=None, status="M", added=1, deleted=0, lines=()):
    from triage.diff import FileChange

    return FileChange(path, old_path, status, added, deleted, tuple(lines))


def cs(*files):
    from triage.diff import ChangeSet

    return ChangeSet(tuple(files))


def run_pm(ctx):
    from triage.engine import assess
    from triage.validators.pre_merge import pre_merge_validators

    return assess(
        ctx,
        pre_merge_validators(gitleaks_runner=lambda *a: []),
        policy_version="p",
        catalog_version="c",
    )


def _assessment(**data):
    from triage.models import Assessment, Controls, new_assessment_id

    base = dict(
        assessment_id=new_assessment_id(), story_key="123", mode="shadow",
        policy_version="config@abc", catalog_version="config@abc", created_at=NOW,
        eligible=True, tier=0, tier_floor=0, component="storefront-ui",
        repo="acme/shop-web", findings=[], errors=[],
        controls=Controls(min_approvals=1, code_owner_required=False,
                          blocked=False, override_allowed=False),
    )
    base.update(data)
    return Assessment(**base)


def intake_assessment(**over):
    return _assessment(**{"checkpoint": "intake", "status": "eligible", **over})


def pm_assessment(*, pr: str, lines: int, created_at, **over):
    from triage.models import SizeStats

    return _assessment(**{"checkpoint": "pre_merge", "pr": pr, "created_at": created_at,
                          "size": SizeStats(lines=lines, files=1, top_dirs=["apps"]), **over})
