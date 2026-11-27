"""Modelli dei dati del triage: request canonica e scheda di rischio."""

from __future__ import annotations

import hashlib
import json
import uuid
from datetime import datetime
from typing import Annotated, Literal

from pydantic import BaseModel, Field

Tier = Annotated[int, Field(ge=0, le=2)]


def new_assessment_id() -> str:
    return "ra_" + uuid.uuid4().hex


class SourceRef(BaseModel):
    tracker: str
    task_id: str
    url: str
    fetched_at: datetime


class Request(BaseModel):
    """Request canonica. I campi della storia sono opzionali: l'assenza la rileva V1."""

    key: str
    title: str
    component: str | None = None
    estimate: float | None = None
    type: str | None = None
    context: str | None = None
    expected_behavior: str | None = None
    acceptance_criteria: list[str] = Field(default_factory=list)
    out_of_scope: str | None = None
    references: list[str] = Field(default_factory=list)
    labels: list[str] = Field(default_factory=list)
    source: SourceRef


def request_hash(request: Request) -> str:
    """Versione della request: hash dei campi della storia, escluso `source` (quando e da dove è stata letta)."""
    payload = json.dumps(
        request.model_dump(mode="json", exclude={"source"}),
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
    )
    return "sha256:" + hashlib.sha256(payload.encode("utf-8")).hexdigest()


class Finding(BaseModel):
    rule: str
    tier: Tier = 0
    eligible: bool = True
    always_block: bool = False
    evidence: list[str] = Field(default_factory=list)


class SizeStats(BaseModel):
    lines: int
    files: int
    top_dirs: list[str]


class Controls(BaseModel):
    min_approvals: int
    code_owner_required: bool
    blocked: bool
    override_allowed: bool


class Assessment(BaseModel):
    schema_version: str = "0.2"
    assessment_id: str
    story_key: str
    pr: str | None = None
    checkpoint: Literal["intake", "pre_merge"]
    mode: Literal["shadow", "enforce"]
    policy_version: str
    catalog_version: str
    created_at: datetime
    eligible: bool
    tier: Tier
    tier_floor: Tier
    status: Literal["eligible", "needs_info", "excluded"] | None = None
    component: str | None = None
    repo: str | None = None
    intake_assessment_id: str | None = None
    size: SizeStats | None = None
    findings: list[Finding]
    errors: list[str]
    controls: Controls
    artifact_versions: dict[str, str] = Field(default_factory=dict)
