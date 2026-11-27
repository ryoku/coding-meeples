import hashlib
import hmac
import json

import pytest

from tests.helpers import intake_assessment
from triage.models import Finding
from triage_service.tracker import InvalidWebhook, TrackerError, TriggerEvent
from triage_service.wrike.adapter import WrikeAdapter, render_comment
from triage_service.wrike.client import WrikeError
from tests.service.conftest import load_fixture

SECRET = "segreto-webhook"
HANDSHAKE = b'{"requestType": "WebHook secret verification"}'


def hmac_hex(key: str, value: bytes) -> str:
    return hmac.new(key.encode(), value, hashlib.sha256).hexdigest()


def signed(body: bytes) -> dict:
    return {"X-Hook-Signature": hmac_hex(SECRET, body)}


def event_body(status_id: str, task_id: str = "IEA1") -> bytes:
    return json.dumps([{
        "taskId": task_id, "webhookId": "WH1", "eventAuthorId": "U1",
        "eventType": "TaskStatusChanged", "oldStatus": "Active", "status": "Active",
        "oldCustomStatusId": "ST_OLD", "customStatusId": status_id,
        "lastUpdatedDate": "2026-11-26T09:00:00Z",
    }]).encode()


class FakeWrikeClient:
    def __init__(self):
        self.calls, self.updates, self.comments = [], [], []
        self.fail_next = None

    def _maybe_fail(self):
        if self.fail_next:
            e, self.fail_next = self.fail_next, None
            raise e

    def custom_fields(self):
        self.calls.append("custom_fields")
        return [{"id": f"CF_{k.upper()}", "title": t} for k, t in
                [("comp", "Componente"), ("est", "Stima"), ("type", "Tipo"),
                 ("lab", "Etichette"), ("tier", "Tier triage")]]

    def workflows(self):
        self.calls.append("workflows")
        names = {"ST_TRIGGER": "Pronto per l'agente", "ST_ELIGIBLE": "Idonea",
                 "ST_NEEDS_INFO": "Serve info", "ST_EXCLUDED": "Esclusa"}
        return [{"id": "W1", "name": "Agente",
                 "customStatuses": [{"id": i, "name": n} for i, n in names.items()]}]

    def get_task(self, task_id):
        self.calls.append("get_task")
        self._maybe_fail()
        task = load_fixture("wrike_task.json")
        task["customFields"] = [{"id": "CF_COMP", "value": "storefront-ui"},
                                {"id": "CF_EST", "value": "2"}]
        return task

    def update_task(self, task_id, *, custom_status_id, custom_fields):
        self._maybe_fail()
        self.updates.append((task_id, custom_status_id, custom_fields))

    def add_comment(self, task_id, html):
        self._maybe_fail()
        self.comments.append((task_id, html))


@pytest.fixture
def client():
    return FakeWrikeClient()


@pytest.fixture
def adapter(client, tracker_cfg):
    return WrikeAdapter(client, lambda: tracker_cfg, SECRET)


def test_handshake_returns_hmac_of_challenge(adapter):
    r = adapter.handle_webhook({"X-Hook-Secret": "sfida123", **signed(HANDSHAKE)}, HANDSHAKE)
    assert r.events == [] and r.response_headers["X-Hook-Secret"] == hmac_hex(SECRET, b"sfida123")


def test_handshake_with_bad_signature_is_rejected(adapter):
    with pytest.raises(InvalidWebhook):
        adapter.handle_webhook({"X-Hook-Secret": "sfida123", "X-Hook-Signature": "0" * 64}, HANDSHAKE)


def test_rejects_bad_signature(adapter):
    with pytest.raises(InvalidWebhook):
        adapter.handle_webhook({"x-hook-signature": "firma-sbagliata"}, event_body("ST_TRIGGER"))


def test_rejects_missing_signature(adapter):
    with pytest.raises(InvalidWebhook):
        adapter.handle_webhook({}, event_body("ST_TRIGGER"))


def test_trigger_event_extracted_with_stable_key(adapter):
    body = event_body("ST_TRIGGER")
    r = adapter.handle_webhook({"x-hook-signature": hmac_hex(SECRET, body)}, body)
    assert r.events == [TriggerEvent(key="wrike:IEA1:ST_TRIGGER:2026-11-26T09:00:00Z", task_id="IEA1")]


def test_own_status_writes_are_ignored(adapter):
    body = event_body("ST_ELIGIBLE")       # lo stato che P1 stesso scrive
    assert adapter.handle_webhook(signed(body), body).events == []


def test_fetch_wraps_wrike_error(adapter, client):
    client.fail_next = WrikeError("GET /tasks/IEA1: 503")
    with pytest.raises(TrackerError):
        adapter.fetch("IEA1")


def test_publish_needs_info(adapter, client):
    adapter.publish("IEA1", intake_assessment(status="needs_info", tier_floor=1))
    assert client.updates == [("IEA1", "ST_NEEDS_INFO", {"CF_TIER": "1"})] and len(client.comments) == 1


def test_comment_escapes_html(tracker_cfg):
    a = intake_assessment(findings=[Finding(rule="V1.component.unknown", eligible=False,
                                            evidence=["componente non presente nel catalogo: <img src=x onerror=alert(1)>"])])
    html = render_comment(a, tracker_cfg)
    assert "<img" not in html and "&lt;img" in html


def test_meta_resolved_once(adapter, client):
    adapter.fetch("IEA1")
    adapter.fetch("IEA1")
    assert client.calls.count("custom_fields") == 1


def test_event_without_last_updated_gets_distinct_keys(adapter):
    def body(author):
        ev = json.loads(event_body("ST_TRIGGER"))[0]
        del ev["lastUpdatedDate"]
        ev["eventAuthorId"] = author
        return json.dumps([ev]).encode()
    k1 = adapter.handle_webhook(signed(body("U1")), body("U1")).events[0].key
    k2 = adapter.handle_webhook(signed(body("U2")), body("U2")).events[0].key
    assert k1 != k2 and not k1.endswith(":")
