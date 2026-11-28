import json

import pytest

from triage_action.http import HttpError
from triage_action.service import ServiceClient, ServiceUnavailable

PR = "https://github.com/acme/shop-web/pull/7"


def client(h):
    return ServiceClient("https://t/", "s3cret", h)


def test_service_sends_bearer_and_parses(fake_http):
    fake_http.reply(200, {"version": "config@abc", "catalog": {}, "policy": {}})
    assert client(fake_http).config()["version"] == "config@abc"
    assert fake_http.calls[0].headers["Authorization"] == "Bearer s3cret"
    assert fake_http.calls[0].url == "https://t/api/v1/config"


def test_service_401_is_unavailable_without_token_in_message(fake_http):
    fake_http.reply(401, {"error": "non autorizzato"})
    with pytest.raises(ServiceUnavailable) as e:
        client(fake_http).config()
    assert "s3cret" not in str(e.value) and "401" in str(e.value)
    assert "GET" in str(e.value) and "/api/v1/config" in str(e.value)


def test_service_network_error_is_unavailable(fake_http):
    fake_http.fail(HttpError("timeout"))
    with pytest.raises(ServiceUnavailable) as e:
        client(fake_http).config()
    assert "s3cret" not in str(e.value)


def test_service_invalid_json_is_unavailable(fake_http):
    fake_http.reply(200, b"<html>")
    with pytest.raises(ServiceUnavailable):
        client(fake_http).config()


def test_intake(fake_http):
    fake_http.reply(200, {"assessment": None, "current_request_hash": "h"})
    assert client(fake_http).intake("123")["current_request_hash"] == "h"
    assert fake_http.calls[0].url == "https://t/api/v1/stories/123/intake"


def test_size_history_encodes_exclude_pr(fake_http):
    fake_http.reply(200, [{"tier": "S"}])
    assert client(fake_http).size_history("123", PR) == [{"tier": "S"}]
    assert fake_http.calls[0].url.endswith(
        "/api/v1/stories/123/size-history?exclude_pr=https%3A%2F%2Fgithub.com%2Facme%2Fshop-web%2Fpull%2F7")


def test_post_assessment_sends_json(fake_http):
    fake_http.reply(201, {})
    client(fake_http).post_assessment({"a": 1})
    c = fake_http.calls[0]
    assert c.method == "POST" and json.loads(c.body) == {"a": 1}
    assert c.headers["Content-Type"] == "application/json"


def test_post_assessment_422_is_unavailable(fake_http):
    fake_http.reply(422, {"error": "x"})
    with pytest.raises(ServiceUnavailable) as e:
        client(fake_http).post_assessment({})
    assert "422" in str(e.value)


def test_post_outcome_recorded_true(fake_http):
    fake_http.reply(201, {"recorded": True})
    assert client(fake_http).post_outcome({"kind": "merged"}) is True


def test_post_outcome_duplicate_false(fake_http):
    fake_http.reply(200, {"recorded": False})
    assert client(fake_http).post_outcome({"kind": "merged"}) is False


def test_post_outcome_other_status_is_unavailable(fake_http):
    fake_http.reply(502, {"error": "tracker"})
    with pytest.raises(ServiceUnavailable):
        client(fake_http).post_outcome({})


def test_post_outcome_200_without_recorded_false_is_unavailable(fake_http):
    fake_http.reply(200, {"recorded": True})
    with pytest.raises(ServiceUnavailable):
        client(fake_http).post_outcome({})
