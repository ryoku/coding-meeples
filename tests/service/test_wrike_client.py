import json
from urllib.parse import parse_qs

import httpx
import pytest

from triage.config import ConfigError
from triage_service.tracker_config import (TrackerConfig, TrackerFields, TrackerSections,
                                           TrackerStatuses)
from triage_service.wrike.client import WrikeClient, WrikeError, resolve_meta

BASE = "https://w/api/v4"


def cfg(workflow=None) -> TrackerConfig:
    return TrackerConfig(
        tracker="wrike", workflow=workflow,
        fields=TrackerFields(component="Componente", estimate="Stima", type="Tipo",
                             labels="Etichette", tier="Tier triage"),
        statuses=TrackerStatuses(trigger="Pronto per l'agente", eligible="Idonea",
                                 needs_info="Serve info", excluded="Esclusa"),
        sections=TrackerSections(context="Contesto", expected_behavior="Comportamento atteso",
                                 acceptance_criteria="Criteri di accettazione",
                                 out_of_scope="Fuori scope", references="Riferimenti"),
    )


def client(handler, token="tok"):
    return WrikeClient(token, BASE, transport=httpx.MockTransport(handler))


def api(fields, workflows):
    def handler(req):
        if req.url.path.endswith("/customfields"):
            return httpx.Response(200, json={"data": fields})
        return httpx.Response(200, json={"data": workflows})
    return client(handler)


ALL_FIELDS = [{"id": f"CF{i}", "title": t} for i, t in
              enumerate(["Componente", "Stima", "Tipo", "Etichette", "Tier triage"])]


def wf(id, name, statuses):
    return {"id": id, "name": name,
            "customStatuses": [{"id": f"{id}-{s}", "name": s} for s in statuses]}


STATUSES = ["Pronto per l'agente", "Idonea", "Serve info", "Esclusa"]


def test_get_task_returns_first_item_and_sends_bearer():
    seen = {}

    def handler(req):
        seen["auth"] = req.headers["authorization"]
        return httpx.Response(200, json={"data": [{"id": "IEA1", "title": "t"}]})
    c = client(handler)
    assert c.get_task("IEA1")["id"] == "IEA1" and seen["auth"] == "bearer tok"


def test_http_error_hides_token():
    c = client(lambda r: httpx.Response(403, text="no"), token="tok-segreto")
    with pytest.raises(WrikeError) as e:
        c.get_task("IEA1")
    assert "403" in str(e.value) and "tok-segreto" not in str(e.value)


def test_update_task_payload():
    seen = {}

    def handler(req):
        seen["method"], seen["path"] = req.method, req.url.path
        seen["form"] = {k: v[0] for k, v in parse_qs(req.content.decode()).items()}
        return httpx.Response(200, json={"data": [{}]})
    client(handler).update_task("IEA1", custom_status_id="ST1", custom_fields={"CF5": "1"})
    assert seen["method"] == "PUT" and seen["path"].endswith("/tasks/IEA1")
    assert seen["form"]["customStatus"] == "ST1"
    assert json.loads(seen["form"]["customFields"]) == [{"id": "CF5", "value": "1"}]


def test_resolve_meta_missing_names_listed():
    fields = [f for f in ALL_FIELDS if f["title"] not in ("Stima", "Tier triage")]
    with pytest.raises(ConfigError) as e:
        resolve_meta(api(fields, [wf("W1", "Agente", STATUSES)]), cfg())
    assert "Stima" in str(e.value) and "Tier triage" in str(e.value)


def test_resolve_meta_ambiguous_status():
    workflows = [wf("W1", "Agente", STATUSES), wf("W2", "Altro", ["Idonea"])]
    with pytest.raises(ConfigError, match="ambiguo"):
        resolve_meta(api(ALL_FIELDS, workflows), cfg())
    meta = resolve_meta(api(ALL_FIELDS, workflows), cfg(workflow="Agente"))
    assert meta.status_ids["eligible"] == "W1-Idonea" and meta.field_ids["tier"] == "CF4"
