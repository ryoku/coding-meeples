"""Archivio in memoria, per i test e lo sviluppo locale."""

from __future__ import annotations

import threading
from datetime import datetime, timedelta, timezone

from triage.models import Assessment, Request, SizeStats
from triage_service.outcomes import Outcome
from triage_service.store import STALE_PROCESSING_MINUTES, check_checkpoint


class MemoryStore:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._intakes: list[tuple[Assessment, Request]] = []
        self._pre_merge: list[Assessment] = []
        self._events: dict[str, dict] = {}
        self.outcomes: list[Outcome] = []

    def save_intake(self, request: Request, assessment: Assessment) -> None:
        check_checkpoint(assessment, "intake")
        with self._lock:
            self._intakes.append((assessment.model_copy(deep=True), request.model_copy(deep=True)))

    def latest_intake(self, story_key: str) -> tuple[Assessment, Request] | None:
        with self._lock:
            found = [x for x in self._intakes if x[0].story_key == story_key]
        if not found:
            return None
        a, r = max(found, key=lambda x: x[0].created_at)
        return a.model_copy(deep=True), r.model_copy(deep=True)

    def save_pre_merge(self, assessment: Assessment) -> None:
        check_checkpoint(assessment, "pre_merge")
        with self._lock:
            self._pre_merge.append(assessment.model_copy(deep=True))

    def latest_pre_merge(self, repo: str, pr: str) -> Assessment | None:
        with self._lock:
            found = [a for a in self._pre_merge if a.repo == repo and a.pr == pr]
        return max(found, key=lambda a: a.created_at).model_copy(deep=True) if found else None

    def save_outcome(self, outcome: Outcome) -> bool:
        def key(o: Outcome):
            return (o.repo, o.pr, o.kind, o.actor or "", o.occurred_at)

        with self._lock:
            if any(key(o) == key(outcome) for o in self.outcomes):
                return False
            self.outcomes.append(outcome.model_copy(deep=True))
            return True

    def size_history(self, story_key: str, *, exclude_pr: str | None = None) -> list[SizeStats]:
        latest: dict[str | None, Assessment] = {}
        with self._lock:
            for a in self._pre_merge:
                if a.story_key != story_key or a.size is None:
                    continue
                if exclude_pr is not None and a.pr == exclude_pr:
                    continue
                if a.pr not in latest or a.created_at > latest[a.pr].created_at:
                    latest[a.pr] = a
        ordered = sorted(latest.items(), key=lambda kv: (kv[0] is None, kv[0] or ""))
        return [a.size.model_copy() for _, a in ordered]

    def claim_event(self, key: str, *, tracker: str, task_id: str) -> bool:
        now = datetime.now(timezone.utc)
        with self._lock:
            ev = self._events.get(key)
            if ev is not None:
                stale = ev["status"] == "processing" and \
                    ev["updated_at"] < now - timedelta(minutes=STALE_PROCESSING_MINUTES)
                if ev["status"] != "failed" and not stale:
                    return False
                ev.update(status="processing", attempts=ev["attempts"] + 1, error=None, updated_at=now)
                return True
            self._events[key] = dict(tracker=tracker, task_id=task_id, status="processing",
                                     attempts=1, error=None, received_at=now, updated_at=now)
            return True

    def complete_event(self, key: str) -> None:
        with self._lock:
            self._events[key].update(status="processed", updated_at=datetime.now(timezone.utc))

    def fail_event(self, key: str, error: str) -> None:
        with self._lock:
            self._events[key].update(status="failed", error=error, updated_at=datetime.now(timezone.utc))
