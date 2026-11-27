import pytest

from tests.helpers import NOW
from tests.service.conftest import load_fixture
from triage_service.wrike.mapping import permalink_key, task_to_request


def with_field(task, field_id, value):
    task["customFields"] = [f for f in task["customFields"] if f["id"] != field_id]
    if value is not None:
        task["customFields"].append({"id": field_id, "value": value})
    return task


def mapped(task, tracker_cfg, meta):
    return task_to_request(task, tracker_cfg, meta, fetched_at=NOW)


def test_maps_example_task(meta, tracker_cfg):
    m = task_to_request(load_fixture("wrike_task.json"), tracker_cfg, meta, fetched_at=NOW)
    r = m.request
    assert (r.key, r.component, r.estimate, r.type) == ("123456", "storefront-ui", 2.0, "feature")
    assert len(r.acceptance_criteria) == 3 and r.out_of_scope.startswith("Modifiche al calcolo")
    assert r.source.task_id == "IEAAAAAQKQ" and m.findings == [] and m.errors == []
    assert r.labels == [] and r.references == [
        'Confluence: "Delivery estimate API" (https://confluence.example.com/x/delivery)']


def test_estimate_comma_decimal(meta, tracker_cfg):
    task = with_field(load_fixture("wrike_task.json"), "CF-EST", "2,5")
    assert mapped(task, tracker_cfg, meta).request.estimate == 2.5


def test_estimate_unreadable_is_error(meta, tracker_cfg):
    m = mapped(with_field(load_fixture("wrike_task.json"), "CF-EST", "due"), tracker_cfg, meta)
    assert m.request.estimate is None and m.errors == ["Stima: valore illeggibile 'due'"]


def test_labels_json_array(meta, tracker_cfg):
    task = with_field(load_fixture("wrike_task.json"), "CF-LAB", '["security","ui"]')
    assert mapped(task, tracker_cfg, meta).request.labels == ["security", "ui"]


def test_missing_custom_field_is_none(meta, tracker_cfg):
    m = mapped(with_field(load_fixture("wrike_task.json"), "CF-COMP", None), tracker_cfg, meta)
    assert m.request.component is None and m.errors == [] and m.findings == []


def test_duplicate_required_section_finding(meta, tracker_cfg):
    task = load_fixture("wrike_task.json")
    task["description"] += "<p><b>Contesto</b></p><p>di nuovo</p>"
    m = mapped(task, tracker_cfg, meta)
    assert "V1.section.duplicate" in {f.rule for f in m.findings}
    assert m.findings[0].eligible is False and m.findings[0].evidence == ["sezione duplicata: Contesto"]


def test_permalink_key():
    assert permalink_key("https://www.wrike.com/open.htm?id=123456") == "123456"
    with pytest.raises(ValueError):
        permalink_key("https://www.wrike.com/open.htm")


def test_labels_unreadable_is_error(meta, tracker_cfg):
    m = mapped(with_field(load_fixture("wrike_task.json"), "CF-LAB", '["security"'), tracker_cfg, meta)
    assert m.request.labels == [] and m.errors == ["Etichette: valore illeggibile '[\"security\"'"]
