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

from triage.config import Catalog, ConfigError, Policy, load_catalog, load_policy
from triage_service.tracker_config import TrackerConfig, load_tracker_config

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

    def _raw(self, name: str) -> dict:
        try:
            return yaml.safe_load((self.directory / name).read_text(encoding="utf-8"))
        except (OSError, yaml.YAMLError) as e:
            raise ConfigError(f"{name}: {e}") from e

    def current(self) -> LoadedConfig:
        with self._lock:
            sha = self._git("rev-parse", "HEAD")
            if self._git("status", "--porcelain", "--", *FILES):
                raise ConfigError("configurazione con modifiche non committate")
            if self._loaded is None or sha != self._sha:
                d = self.directory
                self._loaded = LoadedConfig(
                    version="config@" + sha[:12],
                    catalog=load_catalog(d / "catalog.yaml"),
                    policy=load_policy(d / "policy.yaml"),
                    tracker=load_tracker_config(d / "tracker.yaml"),
                    catalog_raw=self._raw("catalog.yaml"),
                    policy_raw=self._raw("policy.yaml"),
                )
                self._sha = sha
            return self._loaded
