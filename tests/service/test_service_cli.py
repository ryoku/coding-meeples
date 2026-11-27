import os

import pytest
from fastapi.testclient import TestClient

from triage_service.cli import build_app, main
from triage_service.settings import Settings


def test_cli_missing_env_exits_2(capsys, monkeypatch):
    for k in ("TRIAGE_CONFIG_DIR", "TRIAGE_DATABASE_URL", "WRIKE_TOKEN"):
        monkeypatch.delenv(k, raising=False)
    assert main(["migrate"]) == 2 and "TRIAGE_DATABASE_URL" in capsys.readouterr().err


@pytest.mark.postgres
def test_build_app_healthz(config_dir, tmp_path, monkeypatch):
    url = os.environ.get("TRIAGE_TEST_DATABASE_URL")
    if not url:
        pytest.skip("TRIAGE_TEST_DATABASE_URL non definita")
    tokens = tmp_path / "tokens.yaml"
    tokens.write_text("acme/shop-web: " + "a" * 64 + "\n")
    for k, v in {"TRIAGE_CONFIG_DIR": str(config_dir.root), "TRIAGE_DATABASE_URL": url,
                 "TRIAGE_API_TOKENS_FILE": str(tokens), "WRIKE_TOKEN": "tok",
                 "WRIKE_WEBHOOK_SECRET": "segreto"}.items():
        monkeypatch.setenv(k, v)
    assert main(["migrate"]) == 0
    r = TestClient(build_app(Settings.from_env(os.environ))).get("/healthz")
    assert r.status_code == 200 and r.json()["config_version"].startswith("config@")
