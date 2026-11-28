"""Esiti osservati su una PR (label, richieste di modifiche, merge), per misurare il triage."""

from __future__ import annotations

from typing import Literal

from pydantic import AwareDatetime, BaseModel

ACCEPTED_KINDS = ("changes_requested", "label_too_high", "label_too_low", "merged")


class Outcome(BaseModel):
    repo: str
    pr: str
    story_key: str | None
    kind: Literal[*ACCEPTED_KINDS]
    actor: str | None
    reason: str | None = None
    occurred_at: AwareDatetime
    details: dict = {}
