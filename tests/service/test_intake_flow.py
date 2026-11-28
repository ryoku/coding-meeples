import pytest

from tests.helpers import good_request
from triage.models import request_hash
from triage_service.config_source import ConfigSource
from triage_service.intake import IntakeView, current_intake, handle_trigger, run_intake
from triage_service.tracker import MappingResult, TrackerError, TriggerEvent


@pytest.fixture
def deps(fake_tracker, config_dir, memory_store):
    return dict(tracker=fake_tracker, config=ConfigSource(config_dir.root), store=memory_store)


def test_eligible_story_saved_and_published(fake_tracker, config_dir, memory_store):
    a = run_intake("IEA1", tracker=fake_tracker, config=ConfigSource(config_dir.root), store=memory_store)
    assert a.status == "eligible" and fake_tracker.published == [("IEA1", a)]
    saved, req = memory_store.latest_intake("123")
    assert saved == a and a.artifact_versions["request"] == request_hash(req)
    assert a.policy_version == ConfigSource(config_dir.root).current().version


def test_mapping_errors_still_published(fake_tracker, deps):
    fake_tracker.results = [MappingResult(request=good_request(key="123", estimate=None),
                                          errors=["Stima: valore illeggibile 'due'"])]
    a = run_intake("IEA1", **deps)
    assert a.status == "needs_info" and a.tier == 2 and fake_tracker.published == [("IEA1", a)]


def test_duplicate_event_processed_once(fake_tracker, deps):
    ev = TriggerEvent(key="k1", task_id="IEA1")
    assert handle_trigger(ev, **deps) is not None and handle_trigger(ev, **deps) is None
    assert len(fake_tracker.published) == 1


def test_failed_fetch_allows_retry(fake_tracker, deps):
    ev = TriggerEvent(key="k2", task_id="IEA1")
    fake_tracker.results = [TrackerError("GET /tasks/IEA1: HTTP 503")]
    with pytest.raises(TrackerError):
        handle_trigger(ev, **deps)
    assert fake_tracker.published == []
    assert handle_trigger(ev, **deps) is not None and len(fake_tracker.published) == 1


def test_current_intake_detects_edit(fake_tracker, deps, memory_store):
    run_intake("IEA1", **deps)
    fake_tracker.results = [MappingResult(request=good_request(key="123", title="cambiato"))]
    view = current_intake("123", tracker=fake_tracker, store=memory_store)
    assert view.current_request_hash != view.assessment.artifact_versions["request"]
    assert fake_tracker.fetched[-1] == "IEA1"


def test_current_intake_none_without_p1(fake_tracker, memory_store):
    assert current_intake("999", tracker=fake_tracker, store=memory_store) == IntakeView(None, None)
