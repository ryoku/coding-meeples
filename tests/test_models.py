from datetime import datetime, timedelta, timezone

import pytest
from pydantic import ValidationError

from triage.models import (
    Assessment,
    Controls,
    Finding,
    Request,
    SourceRef,
    new_assessment_id,
    request_hash,
)
from tests.helpers import good_request

NOW = datetime(2026, 11, 24, 10, 0, tzinfo=timezone.utc)


def make_assessment() -> Assessment:
    return Assessment(
        assessment_id=new_assessment_id(),
        story_key="123",
        checkpoint="intake",
        mode="shadow",
        policy_version="abc",
        catalog_version="abc",
        created_at=NOW,
        eligible=True,
        tier=1,
        tier_floor=1,
        findings=[Finding(rule="V2b.criticality", tier=1)],
        errors=[],
        controls=Controls(
            min_approvals=2, code_owner_required=True, blocked=False, override_allowed=False
        ),
    )


def test_finding_rejects_tier_out_of_range():
    with pytest.raises(ValidationError):
        Finding(rule="X", tier=3)


def test_assessment_roundtrips_json():
    a = make_assessment()
    again = Assessment.model_validate_json(a.model_dump_json())
    assert again == a
    assert again.schema_version == "0.2"


def test_request_allows_missing_story_fields():
    r = Request(
        key="123",
        title="t",
        source=SourceRef(tracker="wrike", task_id="IEA", url="u", fetched_at=NOW),
    )
    assert r.component is None and r.acceptance_criteria == []


def test_new_assessment_id_prefix():
    assert new_assessment_id().startswith("ra_")


def test_request_hash_ignores_source():
    a = good_request()
    b = good_request(source=SourceRef(tracker="wrike", task_id="X", url="altro",
                                      fetched_at=NOW + timedelta(hours=1)))
    assert request_hash(a) == request_hash(b)
    assert request_hash(a).startswith("sha256:") and len(request_hash(a)) == 71


@pytest.mark.parametrize("over", [dict(title="x"), dict(acceptance_criteria=["a"]),
                                  dict(labels=["security"]), dict(estimate=3), dict(context="altro")])
def test_request_hash_changes_with_story_fields(over):
    assert request_hash(good_request(**over)) != request_hash(good_request())
