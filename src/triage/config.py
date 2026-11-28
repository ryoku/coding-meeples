"""Catalogo dei componenti e policy: modelli e caricamento da YAML."""

from __future__ import annotations

from datetime import date
from pathlib import Path
from typing import Literal

import yaml
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator

Criticality = Literal["low", "medium", "high"]


class ConfigError(ValueError):
    """File di configurazione illeggibile o non conforme allo schema."""


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


class _Versioned(_Strict):
    version: str

    @field_validator("version", mode="before")
    @classmethod
    def _version_to_str(cls, v):
        return str(v)


class Qualification(_Strict):
    """Qualificazione del componente (sintesi §5). Nella v0 è solo validata, non vincolante."""

    status: Literal["qualified", "not_qualified", "under_review"]
    profile_path: str
    profile_sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    approved_by: str
    approved_at: date


class Component(_Strict):
    repo: str
    path: str = ""
    owners: list[str] = []
    criticality: Criticality
    excluded: bool = False
    qualification: Qualification | None = None


class Catalog(_Versioned):
    components: dict[str, Component]


class SizeThresholds(_Strict):
    lines: int
    files: int
    top_dirs: int


class IntakePolicy(_Strict):
    required_sections: list[Literal["context", "expected_behavior", "acceptance_criteria"]]
    max_story_points: float
    excluded_types: list[str]
    excluded_labels: list[str]
    criticality_floor: dict[Criticality, int]


class PathsPolicy(_Strict):
    stop: list[str]
    tier_1: list[str]


class SizePolicy(_Strict):
    ignore: list[str]
    tier_1: SizeThresholds
    tier_2: SizeThresholds


class TestsPolicy(_Strict):
    __test__ = False  # non è una classe di test per pytest

    globs: list[str]
    disable_patterns: list[str]


class SecretsPolicy(_Strict):
    on_finding: Literal["stop"]


class PreMergePolicy(_Strict):
    paths: PathsPolicy
    size: SizePolicy
    tests: TestsPolicy
    secrets: SecretsPolicy
    repo_mismatch_tier: int


class Policy(_Versioned):
    mode: Literal["shadow", "enforce"]
    intake: IntakePolicy
    pre_merge: PreMergePolicy


def _load(path: Path, model):
    try:
        data = yaml.safe_load(Path(path).read_text(encoding="utf-8"))
        return model.model_validate(data)
    except (OSError, yaml.YAMLError, ValidationError) as e:
        raise ConfigError(f"{Path(path).name}: {e}") from e


def load_catalog(path: Path) -> Catalog:
    return _load(path, Catalog)


def load_policy(path: Path) -> Policy:
    return _load(path, Policy)
