"""Configurazione versionata: catalogo, policy e mappatura del tracker da un checkout Git.

La versione è il commit: il servizio rifiuta di valutare con file modificati e non
committati, perché la versione registrata nella scheda non corrisponderebbe ai file usati.
"""

from __future__ import annotations

import subprocess
import threading
from dataclasses import dataclass
from pathlib import Path

import yaml
from pydantic import ValidationError

from triage.config import Catalog, ConfigError, Policy
from triage_service.tracker_config import TrackerConfig

FILES = ("catalog.yaml", "policy.yaml", "tracker.yaml")


@dataclass(frozen=True)
class LoadedConfig:
    version: str
    catalog: Catalog
    policy: Policy
    tracker: TrackerConfig
    catalog_raw: dict
    policy_raw: dict


class ConfigSource:
    def __init__(self, directory: Path):
        self.directory = Path(directory)
        self._lock = threading.Lock()
        self._sha: str | None = None
        self._loaded: LoadedConfig | None = None

    def _git(self, *args: str) -> str:
        try:
            return subprocess.run(
                ["git", "-C", str(self.directory), *args],
                check=True, capture_output=True, text=True,
            ).stdout.strip()
        except (OSError, subprocess.CalledProcessError) as e:
            detail = getattr(e, "stderr", "") or str(e)
            raise ConfigError(f"repository di configurazione: git {args[0]}: {detail.strip()}") from e

    def _committed(self, sha: str, name: str) -> dict:
        """Contenuto del file nel commit `sha`, non nella working tree: versione e file coincidono."""
        try:
            return yaml.safe_load(self._git("show", f"{sha}:{name}"))
        except yaml.YAMLError as e:
            raise ConfigError(f"{name}: {e}") from e

    @staticmethod
    def _model(name: str, model, data: dict):
        try:
            return model.model_validate(data)
        except ValidationError as e:
            raise ConfigError(f"{name}: {e}") from e

    def current(self) -> LoadedConfig:
        with self._lock:
            sha = self._git("rev-parse", "HEAD")
            if self._git("status", "--porcelain", "--", *FILES):
                raise ConfigError("configurazione con modifiche non committate")
            if self._loaded is None or sha != self._sha:
                catalog, policy, tracker = (self._committed(sha, n) for n in FILES)
                self._loaded = LoadedConfig(
                    version="config@" + sha[:12],
                    catalog=self._model("catalog.yaml", Catalog, catalog),
                    policy=self._model("policy.yaml", Policy, policy),
                    tracker=self._model("tracker.yaml", TrackerConfig, tracker),
                    catalog_raw=catalog,
                    policy_raw=policy,
                )
                self._sha = sha
            return self._loaded
