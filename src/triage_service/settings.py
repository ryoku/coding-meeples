"""Impostazioni del servizio dalle variabili d'ambiente."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path

from triage.config import ConfigError

REQUIRED = ("TRIAGE_CONFIG_DIR", "TRIAGE_DATABASE_URL", "TRIAGE_API_TOKENS_FILE",
            "WRIKE_TOKEN", "WRIKE_WEBHOOK_SECRET")


@dataclass(frozen=True)
class Settings:
    config_dir: Path
    database_url: str
    api_tokens_file: Path
    wrike_token: str
    wrike_webhook_secret: str
    wrike_api_base: str = "https://www.wrike.com/api/v4"

    def __repr__(self) -> str:  # i segreti non finiscono nei log
        return f"Settings(config_dir={self.config_dir!s}, wrike_api_base={self.wrike_api_base})"

    @classmethod
    def from_env(cls, env: Mapping[str, str]) -> Settings:
        missing = [name for name in REQUIRED if not env.get(name)]
        if missing:
            raise ConfigError("variabili d'ambiente mancanti: " + ", ".join(missing))
        extra = {"wrike_api_base": env["WRIKE_API_BASE"]} if env.get("WRIKE_API_BASE") else {}
        return cls(
            config_dir=Path(env["TRIAGE_CONFIG_DIR"]),
            database_url=env["TRIAGE_DATABASE_URL"],
            api_tokens_file=Path(env["TRIAGE_API_TOKENS_FILE"]),
            wrike_token=env["WRIKE_TOKEN"],
            wrike_webhook_secret=env["WRIKE_WEBHOOK_SECRET"],
            **extra,
        )
