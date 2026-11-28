from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta

import psycopg
import pytest

from tests.helpers import NOW, good_request, intake_assessment, pm_assessment
from triage_service.outcomes import Outcome

PR = "https://github.com/acme/shop-web/pull/7"


def test_latest_intake_returns_most_recent(store):
    r1, r2 = good_request(title="prima"), good_request(title="dopo")
    store.save_intake(r1, intake_assessment(created_at=NOW))
    store.save_intake(r2, intake_assessment(created_at=NOW + timedelta(minutes=1)))
    a, r = store.latest_intake("123")
    assert r == r2 and a.created_at == NOW + timedelta(minutes=1)


def test_latest_intake_none_for_unknown(store):
    assert store.latest_intake("999") is None


def test_size_history_latest_per_pr_excluding_current(store):
    store.save_pre_merge(pm_assessment(pr="pr/1", lines=10, created_at=NOW))
    store.save_pre_merge(pm_assessment(pr="pr/1", lines=30, created_at=NOW + timedelta(minutes=1)))
    store.save_pre_merge(pm_assessment(pr="pr/2", lines=5, created_at=NOW))
    assert [s.lines for s in store.size_history("123", exclude_pr="pr/2")] == [30]


def test_save_rejects_wrong_checkpoint(store):
    with pytest.raises(ValueError):
        store.save_pre_merge(intake_assessment(created_at=NOW))


def test_claim_event_lifecycle(store):
    assert store.claim_event("k", tracker="wrike", task_id="T") is True
    assert store.claim_event("k", tracker="wrike", task_id="T") is False
    store.fail_event("k", "boom")
    assert store.claim_event("k", tracker="wrike", task_id="T") is True
    store.complete_event("k")
    assert store.claim_event("k", tracker="wrike", task_id="T") is False


def test_claim_event_concurrent(store):
    with ThreadPoolExecutor(10) as ex:
        results = list(ex.map(lambda _: store.claim_event("c", tracker="wrike", task_id="T"), range(10)))
    assert results.count(True) == 1


@pytest.mark.postgres
def test_outcomes_intervention_constraint(pg_store):
    with pytest.raises(psycopg.errors.CheckViolation):
        pg_store.execute("insert into outcomes (repo, pr, kind, intervention, occurred_at) values ('r','p','merged','altro', now())")


def _outcome(**over):
    data = dict(repo="acme/shop-web", pr=PR, story_key="123", kind="label_too_high",
                actor="ana", occurred_at=NOW)
    data.update(over)
    return Outcome(**data)


def test_save_outcome_idempotent(store):
    o = _outcome()
    assert store.save_outcome(o) is True and store.save_outcome(o) is False


def test_save_outcome_null_actor_dedup(store):
    o = _outcome(actor=None)
    assert store.save_outcome(o) is True and store.save_outcome(o) is False


def test_save_outcome_distinct_kind_or_time_recorded(store):
    assert store.save_outcome(_outcome()) is True
    assert store.save_outcome(_outcome(kind="merged")) is True
    assert store.save_outcome(_outcome(occurred_at=NOW + timedelta(seconds=1))) is True


def test_latest_pre_merge(store):
    other = "https://github.com/acme/shop-web/pull/8"
    store.save_pre_merge(pm_assessment(pr=PR, lines=10, created_at=NOW))
    newer = pm_assessment(pr=PR, lines=20, created_at=NOW + timedelta(minutes=1))
    store.save_pre_merge(newer)
    assert store.latest_pre_merge("acme/shop-web", PR).assessment_id == newer.assessment_id
    assert store.latest_pre_merge("acme/shop-web", other) is None
    assert store.latest_pre_merge("acme/altro", PR) is None
