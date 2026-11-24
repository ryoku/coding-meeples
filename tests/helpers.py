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
