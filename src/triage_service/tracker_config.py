"""Mappatura del tracker (`tracker.yaml`): nomi di campi, stati e sezioni del cliente."""

from __future__ import annotations

from pathlib import Path

import yaml
from pydantic import BaseModel, ConfigDict, ValidationError

from triage.config import ConfigError


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


class TrackerFields(_Strict):
    component: str
    estimate: str
    type: str
    labels: str
    tier: str


class TrackerStatuses(_Strict):
    trigger: str
    eligible: str
    needs_info: str
    excluded: str


class TrackerSections(_Strict):
    context: str
    expected_behavior: str
    acceptance_criteria: str
    out_of_scope: str
    references: str


class TrackerConfig(_Strict):
    tracker: str
    workflow: str | None = None
    fields: TrackerFields
    statuses: TrackerStatuses
    sections: TrackerSections


def load_tracker_config(path: Path) -> TrackerConfig:
    try:
        data = yaml.safe_load(Path(path).read_text(encoding="utf-8"))
        return TrackerConfig.model_validate(data)
    except (OSError, yaml.YAMLError, ValidationError) as e:
        raise ConfigError(f"{Path(path).name}: {e}") from e
