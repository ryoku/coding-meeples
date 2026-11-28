from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta

import psycopg
import pytest

from tests.helpers import NOW, good_request, intake_assessment, pm_assessment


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
