import hashlib
from datetime import timedelta

import pytest
from fastapi.testclient import TestClient

from tests.helpers import NOW, intake_assessment, pm_assessment
from triage.config import ConfigError
from triage_service.app import create_app
from triage_service.auth import load_api_tokens
from triage_service.config_source import ConfigSource
from triage_service.intake import run_intake
from triage_service.tracker import InvalidWebhook, TrackerError, TriggerEvent


def bearer(token):
    return {"Authorization": f"Bearer {token}"}


@pytest.fixture
def config(config_dir):
    return ConfigSource(config_dir.root)


@pytest.fixture
def client(config, memory_store, fake_tracker):
    tokens = {"acme/shop-web": hashlib.sha256(b"tok-web").hexdigest()}
    app = create_app(config=config, store=memory_store, tracker=fake_tracker, api_tokens=tokens)
    return TestClient(app, raise_server_exceptions=False)


def test_webhook_invalid_signature_401_nothing_stored(client, fake_tracker, memory_store):
    fake_tracker.webhook_raises = InvalidWebhook()
    assert client.post("/webhooks/tracker", content=b"[]").status_code == 401
    assert memory_store.latest_intake("123") is None and fake_tracker.fetched == []


def test_webhook_trigger_runs_intake(client, fake_tracker, memory_store):
    fake_tracker.webhook_events = [TriggerEvent("k1", "IEA1")]
    r = client.post("/webhooks/tracker", content=b"[]")
    assert r.status_code == 200 and r.json() == {"processed": 1}
    assert memory_store.latest_intake("123") is not None


def test_webhook_handshake_headers(client, fake_tracker):
    fake_tracker.webhook_headers = {"X-Hook-Secret": "abc"}
    r = client.post("/webhooks/tracker", content=b"{}")
    assert r.status_code == 200 and r.headers["X-Hook-Secret"] == "abc" and r.json() == {"processed": 0}


def test_webhook_failure_returns_500(client, fake_tracker, memory_store):
    fake_tracker.webhook_events = [TriggerEvent("k1", "IEA1"), TriggerEvent("k2", "IEA2")]
    fake_tracker.results = [TrackerError("GET /tasks/IEA1: HTTP 503")]
    r = client.post("/webhooks/tracker", content=b"[]")
    assert r.status_code == 500
    assert memory_store._events["k1"]["status"] == "failed"
    assert memory_store._events["k2"]["status"] == "processed"  # gli altri eventi proseguono


def test_api_requires_token(client):
    assert client.get("/api/v1/config").status_code == 401
    assert client.get("/api/v1/config", headers=bearer("sbagliato")).status_code == 401


def test_get_config_returns_version(client, config_dir):
    body = client.get("/api/v1/config", headers=bearer("tok-web")).json()
    assert body["version"].startswith("config@") and "storefront-ui" in body["catalog"]["components"]
    assert body["policy"]["mode"] == "shadow"


def test_get_intake_null_when_missing(client):
    r = client.get("/api/v1/stories/999/intake", headers=bearer("tok-web"))
    assert r.status_code == 200 and r.json() == {"assessment": None, "current_request_hash": None}


def test_get_intake_returns_assessment_and_current_hash(client, fake_tracker, memory_store, config):
    a = run_intake("IEA1", tracker=fake_tracker, config=config, store=memory_store)
    body = client.get("/api/v1/stories/123/intake", headers=bearer("tok-web")).json()
    assert body["assessment"]["assessment_id"] == a.assessment_id
    assert body["current_request_hash"] == a.artifact_versions["request"]


def test_get_intake_tracker_down_502(client, fake_tracker, memory_store, config):
    run_intake("IEA1", tracker=fake_tracker, config=config, store=memory_store)
    fake_tracker.results = [TrackerError("GET /tasks/IEA1: HTTP 503")]
    r = client.get("/api/v1/stories/123/intake", headers=bearer("tok-web"))
    assert r.status_code == 502 and "current_request_hash" not in r.json()


def test_post_assessment_wrong_repo_403(client, memory_store):
    a = pm_assessment(pr="pr/1", lines=10, created_at=NOW, repo="acme/shop-backend")
    r = client.post("/api/v1/assessments", headers=bearer("tok-web"), json=a.model_dump(mode="json"))
    assert r.status_code == 403 and memory_store.size_history("123") == []


def test_post_assessment_unknown_repo_403(client):
    tokens = {"acme/altro": hashlib.sha256(b"tok-altro").hexdigest()}
    app = client.app
    app.state.api_tokens = tokens
    a = pm_assessment(pr="pr/1", lines=10, created_at=NOW, repo="acme/altro")
    r = client.post("/api/v1/assessments", headers=bearer("tok-altro"), json=a.model_dump(mode="json"))
    assert r.status_code == 403


def test_post_assessment_intake_checkpoint_422(client):
    a = intake_assessment()
    r = client.post("/api/v1/assessments", headers=bearer("tok-web"), json=a.model_dump(mode="json"))
    assert r.status_code == 422


def test_post_then_size_history(client):
    a = pm_assessment(pr="pr/1", lines=42, created_at=NOW)
    r = client.post("/api/v1/assessments", headers=bearer("tok-web"), json=a.model_dump(mode="json"))
    assert r.status_code == 201
    h = client.get("/api/v1/stories/123/size-history", params={"exclude_pr": "pr/2"},
                   headers=bearer("tok-web"))
    assert h.status_code == 200 and [s["lines"] for s in h.json()] == [42]
    h = client.get("/api/v1/stories/123/size-history", params={"exclude_pr": "pr/1"},
                   headers=bearer("tok-web"))
    assert h.json() == []


def test_healthz_ok_and_503_on_dirty_config(client, config_dir):
    r = client.get("/healthz")
    assert r.status_code == 200 and r.json()["config_version"].startswith("config@")
    config_dir.write("policy.yaml", "mode: enforce\n")
    assert client.get("/healthz").status_code == 503


def test_load_api_tokens(tmp_path):
    p = tmp_path / "tokens.yaml"
    p.write_text("acme/shop-web: " + "a" * 64 + "\n")
    assert load_api_tokens(p) == {"acme/shop-web": "a" * 64}
    p.write_text("acme/shop-web: non-un-hash\n")
    with pytest.raises(ConfigError):
        load_api_tokens(p)


PR = "https://github.com/acme/shop-web/pull/7"


def outcome_body(**over):
    body = dict(repo="acme/shop-web", pr=PR, story_key="123", kind="merged", actor="ana",
                occurred_at=NOW.isoformat())
    body.update(over)
    return body


def test_post_outcome_records_with_latest_tier(client, memory_store):
    a = pm_assessment(pr=PR, lines=10, created_at=NOW, tier=1)
    assert client.post("/api/v1/assessments", headers=bearer("tok-web"),
                       json=a.model_dump(mode="json")).status_code == 201
    r = client.post("/api/v1/outcomes", json=outcome_body(), headers=bearer("tok-web"))
    assert r.status_code == 201 and r.json() == {"recorded": True}
    details = memory_store.outcomes[-1].details
    assert details["latest_tier"] == 1 and details["latest_assessment_id"] == a.assessment_id


def test_post_outcome_without_assessment_has_no_latest_tier(client, memory_store):
    r = client.post("/api/v1/outcomes", json=outcome_body(), headers=bearer("tok-web"))
    assert r.status_code == 201 and memory_store.outcomes[-1].details == {}


def test_post_outcome_duplicate_not_recorded(client, memory_store):
    first = client.post("/api/v1/outcomes", json=outcome_body(), headers=bearer("tok-web"))
    second = client.post("/api/v1/outcomes", json=outcome_body(), headers=bearer("tok-web"))
    assert first.status_code == 201 and second.status_code == 200
    assert second.json() == {"recorded": False} and len(memory_store.outcomes) == 1


def test_post_outcome_wrong_repo_403(client, memory_store):
    r = client.post("/api/v1/outcomes", json=outcome_body(repo="acme/shop-backend"),
                    headers=bearer("tok-web"))
    assert r.status_code == 403 and memory_store.outcomes == []


def test_post_outcome_unknown_kind_422(client, memory_store):
    r = client.post("/api/v1/outcomes", json=outcome_body(kind="override"), headers=bearer("tok-web"))
    assert r.status_code == 422 and memory_store.outcomes == []


def test_post_outcome_naive_occurred_at_422(client):
    r = client.post("/api/v1/outcomes", json=outcome_body(occurred_at="2026-11-24T10:00:00"),
                    headers=bearer("tok-web"))
    assert r.status_code == 422


def test_post_outcome_requires_token(client):
    assert client.post("/api/v1/outcomes", json=outcome_body()).status_code == 401
