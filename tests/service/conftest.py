"""Fixture del servizio: repository di configurazione, archivio, tracker finto."""

from pathlib import Path

import pytest

from tests.conftest import GitRepo  # solo per l'annotazione

CONFIG = Path(__file__).resolve().parents[2] / "config"


@pytest.fixture
def config_dir(git_repo) -> GitRepo:
    repo = git_repo
    for name in ("catalog", "policy", "tracker"):
        repo.write(f"{name}.yaml", (CONFIG / f"{name}.example.yaml").read_text(encoding="utf-8"))
    repo.commit("configurazione iniziale")
    return repo


def _pg_store():
    import os

    url = os.environ.get("TRIAGE_TEST_DATABASE_URL")
    if not url:
        pytest.skip("TRIAGE_TEST_DATABASE_URL non definita")
    from triage_service.store.postgres import PostgresStore

    class TestPostgresStore(PostgresStore):
        def execute(self, sql: str) -> None:
            with self._connect() as conn:
                conn.execute(sql)

    s = TestPostgresStore(url)
    s.apply_migrations()
    s.execute("truncate requests, assessments, outcomes, webhook_events restart identity")
    return s


@pytest.fixture(params=["memory", pytest.param("postgres", marks=pytest.mark.postgres)])
def store(request):
    if request.param == "memory":
        from triage_service.store.memory import MemoryStore

        return MemoryStore()
    return _pg_store()


@pytest.fixture
def memory_store():
    from triage_service.store.memory import MemoryStore

    return MemoryStore()


@pytest.fixture
def pg_store():
    return _pg_store()


FIXTURES = Path(__file__).parent / "fixtures"


def load_fixture(name: str) -> dict:
    import json

    return json.loads((FIXTURES / name).read_text(encoding="utf-8"))


@pytest.fixture
def tracker_cfg():
    from triage_service.tracker_config import load_tracker_config

    return load_tracker_config(CONFIG / "tracker.example.yaml")


@pytest.fixture
def meta():
    from triage_service.wrike.client import WrikeMeta

    return WrikeMeta(
        field_ids={"component": "CF-COMP", "estimate": "CF-EST", "type": "CF-TYPE",
                   "labels": "CF-LAB", "tier": "CF-TIER"},
        status_ids={"trigger": "ST-TRIGGER", "eligible": "ST-OK", "needs_info": "ST-INFO",
                    "excluded": "ST-EXCL"},
    )
