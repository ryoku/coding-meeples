"""Contratti generici fra il servizio e gli adapter dei tracker."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, field
from datetime import datetime
from typing import Protocol

from triage.models import Assessment, Finding, Request


class TrackerError(RuntimeError):
    """Tracker irraggiungibile o risposta non valida. Non contiene mai credenziali."""


@dataclass
class MappingResult:
    request: Request
    findings: list[Finding] = field(default_factory=list)
    errors: list[str] = field(default_factory=list)


@dataclass(frozen=True)
class TriggerEvent:
    key: str        # chiave di deduplica
    task_id: str    # id API della task


@dataclass
class WebhookResult:
    events: list[TriggerEvent]
    response_headers: dict[str, str] = field(default_factory=dict)


class InvalidWebhook(Exception):
    """Richiesta di webhook non autentica o malformata: va scartata senza effetti."""


class TrackerAdapter(Protocol):
    name: str

    def handle_webhook(self, headers: Mapping[str, str], body: bytes) -> WebhookResult: ...
    def fetch(self, task_id: str, *, now: datetime | None = None) -> MappingResult: ...
    def publish(self, task_id: str, assessment: Assessment) -> None: ...
