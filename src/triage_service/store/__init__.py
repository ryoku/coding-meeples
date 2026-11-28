"""Archivio di schede, istantanee delle request ed eventi del tracker."""

from __future__ import annotations

from typing import Protocol

from triage.models import Assessment, Request, SizeStats

# Un evento `processing` più vecchio di così viene considerato un crash a metà e riprocessato.
STALE_PROCESSING_MINUTES = 10


class Store(Protocol):
    def save_intake(self, request: Request, assessment: Assessment) -> None: ...
    def latest_intake(self, story_key: str) -> tuple[Assessment, Request] | None: ...
    def save_pre_merge(self, assessment: Assessment) -> None: ...
    def size_history(self, story_key: str, *, exclude_pr: str | None = None) -> list[SizeStats]: ...
    def claim_event(self, key: str, *, tracker: str, task_id: str) -> bool: ...
    def complete_event(self, key: str) -> None: ...
    def fail_event(self, key: str, error: str) -> None: ...


def check_checkpoint(assessment: Assessment, expected: str) -> None:
    if assessment.checkpoint != expected:
        raise ValueError(f"scheda {assessment.checkpoint}, attesa {expected}")
