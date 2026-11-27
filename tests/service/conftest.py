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
